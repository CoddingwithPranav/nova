import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { DriveStorageAdapter, type StorageResolver } from '@homelab/storage';
import { resolveLabSettings } from '@homelab/shared';
import { CredentialsService } from '../credentials/credentials.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { STORAGE_RESOLVER } from './storage-resolver.provider.js';
import { posterKeyOf } from './posters.service.js';

/**
 * Moves cold files to the archive tier — the operator's Google Drive.
 *
 * Runs every ten minutes under the same `@Interval` shape as the intermediate
 * sweeper. Each pass: make sure the Drive tier is registered with the resolver
 * (the credential may have been connected since boot), then move a bounded
 * batch of qualifying files, one at a time, **copy → verify → re-point →
 * delete**, in that order and never another:
 *
 *   1. copy the bytes to Drive;
 *   2. compare Drive's MD5 against a fresh MD5 of the hot object — Drive's
 *      `md5Checksum` is authoritative for what it stored, so a mismatch means
 *      the copy is wrong and is deleted, and the hot copy is left alone;
 *   3. rewrite the row's `backend`/`bucket` to the Drive tier in one update,
 *      after which every read resolves there;
 *   4. delete the hot object, and its poster.
 *
 * A crash anywhere leaves the hot copy authoritative and, at worst, an extra
 * copy on Drive that the next pass overwrites. Nothing here can lose the only
 * copy.
 *
 * **What qualifies** is deliberately narrow (`docs/storage.md`): READY, on the
 * hot tier, older than the setting, and either `kept` or the video/thumbnail
 * of a `PublishedPost`. Hot enough to have been shared already; cold enough
 * that a Drive read-back is acceptable. Never an intermediate — those are
 * deleted, not kept — and never an upload.
 *
 * **What must stay hot.** `ctx.shareArtifact` hands a link to Instagram, and
 * Instagram's fetcher gets one shot through the tunnel at whatever speed the
 * origin serves. Serving that from Drive at two requests a second is how a
 * Reel fails to publish for a reason nobody can see. So `shareArtifact`
 * refuses an archived row, and the publisher nodes read from a row that is
 * still hot because a post's own files are archived only *after* it is a
 * PublishedPost — i.e. after it has been published.
 */

const SWEEP_INTERVAL_MS = 10 * 60_000;
/** Files moved per pass. At Drive's pace a 100 MB video is ~15 s of upload. */
const BATCH = 10;
const TIER_BACKEND = 'google-drive';
const FOLDER_NAME = 'Home Lab archive';

@Injectable()
export class ArchiveService {
  private readonly logger = new Logger(ArchiveService.name);
  private running = false;
  /** The credential the registered tier was built from, so a swap re-registers. */
  private registeredFor: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly credentials: CredentialsService,
    @Inject(STORAGE_RESOLVER) private readonly resolver: StorageResolver,
  ) {}

  @Interval(SWEEP_INTERVAL_MS)
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.sweep();
    } catch (cause) {
      this.logger.warn(`Archive sweep failed: ${String(cause)}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Registers the Drive tier from the connected credential, or returns null
   * when there is none. Idempotent, and cheap when nothing changed.
   */
  async ensureTier(): Promise<{ backend: string; bucket: string } | null> {
    const rows = await this.credentials.list('google-drive');
    const connected = rows.find((row) => row.metadata['connectedAt']);
    if (!connected) {
      this.registeredFor = null;
      return null;
    }

    let folderId = connected.metadata['folderId'] ?? '';
    const token = async () => {
      const values = await this.credentials.resolve(connected.id, 'google-drive');
      const access = values['accessToken'];
      if (!access) throw new Error('The Google Drive credential has no access token; press Connect.');
      return access;
    };

    if (!folderId) {
      folderId = await this.findOrCreateFolder(token);
      // Remembered on the credential, so a reconnect finds the same folder
      // rather than making a second one beside it.
      await this.credentials.update(connected.id, { values: { folderId } });
    }

    if (this.registeredFor !== `${connected.id}:${folderId}`) {
      this.resolver.register({
        backend: TIER_BACKEND,
        bucket: folderId,
        adapter: new DriveStorageAdapter({ folderId, token }),
      });
      this.registeredFor = `${connected.id}:${folderId}`;
      this.logger.log(`Google Drive archive tier registered (folder ${folderId})`);
    }
    return { backend: TIER_BACKEND, bucket: folderId };
  }

  /** Exposed for tests and for the operator's "archive now" button. */
  async sweep(now = new Date()): Promise<{ moved: number; failed: number }> {
    const settings = resolveLabSettings(await this.prisma.client.labSetting.findMany({ where: { key: 'storage' } }));
    const afterDays = settings.storage.archiveAfterDays;
    if (afterDays <= 0) return { moved: 0, failed: 0 };

    const tier = await this.ensureTier();
    if (!tier) return { moved: 0, failed: 0 };

    const hot = this.resolver.hotTier();
    const before = new Date(now.getTime() - afterDays * 86_400_000);

    // A published post's own files. `videoArtifactId` is a bare column, not a
    // relation, so the ids are read first; a post that is REMOVED or HIDDEN
    // still counts — its file was published, and that is what makes it cold
    // rather than deletable.
    const posts = await this.prisma.client.publishedPost.findMany({
      select: { videoArtifactId: true, thumbnailArtifactId: true },
    });
    const published = posts.flatMap((post) => [post.videoArtifactId, post.thumbnailArtifactId]).filter((id): id is string => Boolean(id));

    // Qualifying rows: on the hot tier, old enough, and either kept or a
    // published post's own file. Uploads and intermediates never qualify.
    const candidates = await this.prisma.client.artifact.findMany({
      where: {
        status: 'READY',
        source: 'JOB',
        backend: hot.backend,
        bucket: hot.bucket,
        createdAt: { lt: before },
        OR: [
          { metadata: { path: ['kept'], equals: true } },
          ...(published.length > 0 ? [{ id: { in: published } }] : []),
        ],
      },
      select: { id: true, storageKey: true, mimeType: true, bytes: true, checksum: true },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
    });

    let moved = 0;
    let failed = 0;
    for (const row of candidates) {
      try {
        await this.moveOne(row, tier);
        moved += 1;
      } catch (cause) {
        failed += 1;
        this.logger.warn(`Could not archive ${row.id} (${row.storageKey}): ${String(cause)}`);
      }
    }
    if (moved || failed) this.logger.log(`Archive: moved ${moved} to Google Drive, ${failed} failed`);
    return { moved, failed };
  }

  private async moveOne(
    row: { id: string; storageKey: string; mimeType: string; bytes: bigint },
    tier: { backend: string; bucket: string },
  ): Promise<void> {
    const hotStore = this.resolver.hot();
    const archive = this.resolver.forRow(tier);

    // 1. Copy. The bytes stream from one store to the other; nothing is held.
    const written = await archive.write(row.storageKey, await hotStore.read(row.storageKey), { contentType: row.mimeType });

    // 2. Verify. Drive reports the MD5 of what it stored; compute ours from
    //    the hot object and compare. Size alone is not proof of anything.
    const expected = await md5Of(await hotStore.read(row.storageKey));
    if (!written.checksum || written.checksum !== expected) {
      await archive.delete(row.storageKey).catch(() => undefined);
      throw new Error(`checksum mismatch after copy (drive ${written.checksum ?? 'none'}, hot ${expected})`);
    }
    if (written.bytes !== Number(row.bytes)) {
      await archive.delete(row.storageKey).catch(() => undefined);
      throw new Error(`size mismatch after copy (drive ${written.bytes}, row ${row.bytes})`);
    }

    // 3. Re-point. Guarded on the row still being where we read it from, so a
    //    concurrent delete or a second sweeper cannot re-point a row twice.
    const hot = this.resolver.hotTier();
    const repointed = await this.prisma.client.artifact.updateMany({
      where: { id: row.id, status: 'READY', backend: hot.backend, bucket: hot.bucket },
      data: { backend: tier.backend, bucket: tier.bucket, checksum: written.checksum },
    });
    if (repointed.count === 0) {
      await archive.delete(row.storageKey).catch(() => undefined);
      throw new Error('row changed under the sweep; archive copy discarded');
    }

    // 4. Only now is the hot copy surplus. Its poster goes with it; the next
    //    open regenerates one beside the video on Drive.
    await hotStore.delete(row.storageKey);
    await hotStore.delete(posterKeyOf(row.storageKey)).catch(() => undefined);
  }

  private async findOrCreateFolder(token: () => Promise<string>): Promise<string> {
    const headers = async () => ({ authorization: `Bearer ${await token()}`, 'content-type': 'application/json' });
    const q = encodeURIComponent(`name = '${FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
    const found = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`, { headers: await headers() });
    if (!found.ok) throw new Error(`Drive answered ${found.status} looking for the archive folder`);
    const existing = ((await found.json()) as { files?: Array<{ id: string }> }).files?.[0];
    if (existing) return existing.id;

    const created = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST',
      headers: await headers(),
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    });
    if (!created.ok) throw new Error(`Drive answered ${created.status} creating the archive folder`);
    return ((await created.json()) as { id: string }).id;
  }
}

async function md5Of(stream: NodeJS.ReadableStream): Promise<string> {
  const { createHash } = await import('node:crypto');
  const hash = createHash('md5');
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
