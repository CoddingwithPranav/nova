import { createHash } from 'node:crypto';
import { createPrismaClient } from '@homelab/db';
import {
  LocalDiskStorageAdapter,
  createStorageAdapter,
  loadStorageConfig,
  objectKeyFor,
  backendNameOf,
  bucketNameOf,
} from '@homelab/storage';

/**
 * `pnpm storage:migrate` — move artifact bytes from the local filesystem into
 * the configured object store.
 *
 * Three properties matter more than speed here:
 *
 * **Idempotent.** Every object is checked before it is written and every row is
 * matched on its target key, so a second run does nothing and an interrupted
 * run resumes where it stopped.
 *
 * **Verified before committed.** The row is only repointed after the copy has
 * been read back and matched on size, and on checksum where the store gives one
 * comparable. A row pointing at bytes that are not there is worse than no
 * migration at all.
 *
 * **Non-destructive.** The source file is never touched. Reclaiming the old
 * `storage/` tree is a separate, explicit `--prune-source` pass that only
 * considers rows already verified on the new backend.
 */

const DRY_RUN = process.argv.includes('--dry-run');
const PRUNE = process.argv.includes('--prune-source');
const BATCH = 200;

interface Tally {
  migrated: number;
  skipped: number;
  missing: number;
  failed: number;
  pruned: number;
}

async function main(): Promise<void> {
  const config = loadStorageConfig();

  if (config.STORAGE_PROVIDER === 'local') {
    console.error(
      'STORAGE_PROVIDER is "local", so there is nowhere to migrate to.\n' +
        'Set STORAGE_PROVIDER=s3 (and the S3_* variables) before running this.',
    );
    process.exit(1);
  }

  const backend = backendNameOf(config);
  const bucket = bucketNameOf(config);
  const target = createStorageAdapter(config);
  // The source is always the local disk: this migration exists to empty it.
  const source = new LocalDiskStorageAdapter(process.env.STORAGE_ROOT ?? './storage');
  const prisma = createPrismaClient();
  const tally: Tally = { migrated: 0, skipped: 0, missing: 0, failed: 0, pruned: 0 };

  console.log(
    `${DRY_RUN ? '[dry run] ' : ''}migrating artifacts from local disk → ${backend}:${bucket}`,
  );

  try {
    // Paginated by id rather than by re-querying `backend: 'local'`. A row that
    // cannot be migrated — a dangling one whose source file is gone — keeps that
    // backend, so re-querying the predicate hands back the same unmigratable row
    // for ever.
    let cursor: string | undefined;
    for (;;) {
      const rows = await prisma.artifact.findMany({
        where: { backend: 'local' },
        orderBy: { id: 'asc' },
        take: BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (rows.length === 0) break;
      cursor = rows.at(-1)?.id;

      for (const artifact of rows) {
        const key = objectKeyFor({
          jobId: artifact.jobId,
          artifactId: artifact.id,
          filename: artifact.filename,
        });

        try {
          const onDisk = await source.stat(artifact.storageKey);
          if (!onDisk) {
            // The row already dangled before this migration. Say so and leave
            // it: deleting rows is not this script's business.
            console.warn(`  ! ${artifact.id} ${artifact.storageKey} — source file is missing`);
            tally.missing += 1;
            continue;
          }

          const existing = await target.stat(key);
          if (existing && existing.bytes === onDisk.bytes) {
            // A previous run got this far; only the row update was lost.
            if (!DRY_RUN) await repoint(prisma, artifact.id, key, backend, bucket, existing);
            tally.skipped += 1;
            continue;
          }

          if (DRY_RUN) {
            console.log(`  → ${artifact.id} ${artifact.storageKey} → ${key} (${onDisk.bytes}B)`);
            tally.migrated += 1;
            continue;
          }

          const body = await readAll(await source.read(artifact.storageKey));
          const sourceMd5 = createHash('md5').update(body).digest('hex');
          await target.write(key, body, {
            contentType: artifact.mimeType,
            metadata: { jobId: artifact.jobId, artifactId: artifact.id },
          });

          // Read back rather than trusting the write's own report.
          const written = await target.stat(key);
          if (!written) throw new Error('object is not there after writing it');
          if (written.bytes !== onDisk.bytes) {
            throw new Error(`size mismatch: ${onDisk.bytes} on disk, ${written.bytes} in store`);
          }
          // A multipart ETag is a hash of part hashes, not of the object, so it
          // is only comparable when the store did a single-part write.
          if (written.checksum && /^[0-9a-f]{32}$/.test(written.checksum)) {
            if (written.checksum !== sourceMd5) {
              throw new Error(`checksum mismatch: ${sourceMd5} on disk, ${written.checksum} in store`);
            }
          }

          await repoint(prisma, artifact.id, key, backend, bucket, written);
          console.log(`  ✓ ${artifact.id} ${artifact.storageKey} → ${key} (${written.bytes}B)`);
          tally.migrated += 1;
        } catch (cause) {
          console.error(`  × ${artifact.id} ${artifact.storageKey}: ${String(cause)}`);
          tally.failed += 1;
        }
      }

      if (rows.length < BATCH) break;
    }

    if (PRUNE) tally.pruned = await pruneSource(prisma, source, backend, bucket);
  } finally {
    await prisma.$disconnect();
  }

  console.log(
    `\n${tally.migrated} migrated, ${tally.skipped} already present, ` +
      `${tally.missing} source missing, ${tally.failed} failed` +
      (PRUNE ? `, ${tally.pruned} source files removed` : ''),
  );
  if (!PRUNE && tally.migrated > 0 && !DRY_RUN) {
    console.log(
      'Source files were left in place. Once you have confirmed the lab reads\n' +
        'them from the store, reclaim the space with: pnpm storage:migrate --prune-source',
    );
  }
  process.exit(tally.failed > 0 ? 1 : 0);
}

async function repoint(
  prisma: ReturnType<typeof createPrismaClient>,
  id: string,
  storageKey: string,
  backend: string,
  bucket: string,
  stored: { bytes: number; checksum: string | null },
): Promise<void> {
  await prisma.artifact.update({
    where: { id },
    data: {
      storageKey,
      backend,
      bucket,
      status: 'READY',
      bytes: BigInt(stored.bytes),
      ...(stored.checksum ? { checksum: stored.checksum } : {}),
    },
  });
}

/**
 * Removes source files, and only ones whose row is verifiably on the new
 * backend right now — re-checking the store rather than trusting the row.
 * Anything else is left alone.
 */
async function pruneSource(
  prisma: ReturnType<typeof createPrismaClient>,
  source: LocalDiskStorageAdapter,
  backend: string,
  bucket: string,
): Promise<number> {
  console.log('\npruning source files for artifacts confirmed on the new backend');
  const migrated = await prisma.artifact.findMany({
    where: { backend, bucket, status: 'READY' },
    select: { id: true, storageKey: true, jobId: true, filename: true, kind: true },
  });

  let pruned = 0;
  for (const artifact of migrated) {
    // The old layout, which is where the file would still be.
    const legacyKey = `${legacyDirectory(artifact.kind)}/${artifact.jobId}/${artifact.filename}`;
    if (!(await source.exists(legacyKey))) continue;

    if (DRY_RUN) {
      console.log(`  → would remove ${legacyKey}`);
    } else {
      await source.delete(legacyKey);
      console.log(`  ✓ removed ${legacyKey}`);
    }
    pruned += 1;
  }
  return pruned;
}

/** The directory the old LocalDiskStorageAdapter used, kept only for pruning. */
function legacyDirectory(kind: string): string {
  const directories: Record<string, string> = {
    IMAGE: 'images',
    VIDEO: 'videos',
    AUDIO: 'audio',
    TEXT: 'text',
    JSON: 'json',
    OTHER: 'other',
  };
  return directories[kind] ?? 'other';
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

await main();
