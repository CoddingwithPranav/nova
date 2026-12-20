import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { sanitizeFilename, type ByteRange, type StorageAdapter } from '@homelab/tool-sdk';
import { writeArtifact, type ArtifactRowStore, type StorageResolver } from '@homelab/storage';
import type { Readable } from 'node:stream';
import type { Prisma } from '@homelab/db';
import type {
  ArtifactDetail,
  ArtifactDto,
  ArtifactListItem,
  BulkDeleteResult,
  ListArtifactsQuery,
  RefreshArtifactResult,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { STORAGE_RESOLVER } from './storage-resolver.provider.js';
import { toArtifactDetail, toArtifactDto, toArtifactListItem } from './artifact.mapper.js';
import { posterKeyOf } from './posters.service.js';
import type { UploadedPart } from './upload.js';

/** Metadata for a content request, plus the means to start the transfer. */
export interface ContentHandle {
  filename: string;
  mimeType: string;
  size: number;
  modifiedAt: Date;
  open(range?: ByteRange): Promise<Readable>;
}

/** The owning job and its user, selected identically everywhere. */
const JOB_RELATION = {
  select: {
    id: true,
    toolId: true,
    status: true,
    finishedAt: true,
    nodeRunId: true,
    testWorkflowId: true,
    user: { select: { id: true, name: true, email: true } },
    // The run, for the Bin: its status and end decide whether and when
    // retention takes the file, and the Files page links to it.
    nodeRun: {
      select: {
        run: { select: { id: true, workflowId: true, status: true, finishedAt: true, workflow: { select: { name: true } } } },
      },
    },
  },
} as const;

/**
 * The Bin's coarse filter: files of an unfinished run, or of a node test.
 * Finals and kept files are taken out in memory (`inBin`), because a negated
 * JSON-path filter in SQL is NULL — not true — for a row whose metadata is
 * null or lacks the key, and that is most of them.
 */
const BIN_ROWS: Prisma.ArtifactWhereInput = {
  source: 'JOB',
  job: {
    OR: [
      { nodeRun: { run: { status: { in: ['FAILED', 'CANCELLED'] } } } },
      { nodeRunId: null, testWorkflowId: { not: null } },
    ],
  },
};

@Injectable()
export class ArtifactsService {
  private readonly logger = new Logger(ArtifactsService.name);
  private readonly rowStore: ArtifactRowStore;

  constructor(
    private readonly prisma: PrismaService,
    // Every read, stat and delete goes by the row's own tier; every write
    // goes to the hot one. Nothing below this line is provider-aware, and
    // nothing here knows whether an archive tier exists.
    @Inject(STORAGE_RESOLVER) private readonly storage: StorageResolver,
  ) {

    // Prisma narrowed to the two writes the shared artifact writer performs.
    const prismaClient = this.prisma;
    this.rowStore = {
      async createPending(row) {
        await prismaClient.client.artifact.create({
          data: {
            id: row.id,
            jobId: row.jobId,
            source: row.source,
            kind: row.kind,
            filename: row.filename,
            storageKey: row.storageKey,
            backend: row.backend,
            bucket: row.bucket,
            mimeType: row.mimeType,
            status: 'PENDING',
            metadata: (row.metadata ?? null) as Prisma.InputJsonValue,
          },
        });
      },
      async markReady(id, bytes, checksum) {
        await prismaClient.client.artifact.update({
          where: { id },
          data: { status: 'READY', bytes: BigInt(bytes), ...(checksum ? { checksum } : {}) },
        });
      },
    };
  }

  /**
   * Stores a file an operator handed the lab directly.
   *
   * The same two-phase write a job's artifact gets — `writeArtifact` is shared
   * with the worker precisely so this cannot become a second implementation of
   * it. The row has no `jobId` and is marked `UPLOAD` (ADR 0020).
   *
   * The part's stream goes straight to the store, so the bytes are never
   * resident here.
   */
  async upload(part: UploadedPart, actor: string, maxBytes: number, metadata: Record<string, unknown> = {}): Promise<ArtifactDto> {
    const stored = await writeArtifact(
      {
        store: this.rowStore,
        adapter: this.storage.hot(),
        ...this.storage.hotTier(),
        defaultMaxBytes: maxBytes,
      },
      {
        jobId: null,
        filename: part.filename,
        kind: part.kind,
        mimeType: part.mimeType,
        metadata: { ...metadata, uploadedBy: actor, uploadedAt: new Date().toISOString() },
        maxBytes,
      },
      part.stream,
    );

    this.logger.log(`Uploaded "${stored.filename}" (${stored.bytes} bytes) by ${actor}`);

    const row = await this.prisma.client.artifact.findUniqueOrThrow({ where: { id: stored.id } });
    return toArtifactDto(row);
  }

  /**
   * Cursor-paginated, filtered server-side.
   *
   * Filtering in the client instead would silently hide everything past the
   * first page, which is what the Files view did before it paged.
   */
  async list(query: ListArtifactsQuery): Promise<{
    artifacts: ArtifactListItem[];
    nextCursor: string | null;
  }> {
    const where: Prisma.ArtifactWhereInput = {
      // A half-written artifact is not a file yet. Showing PENDING rows would
      // put entries in the Files view whose download is guaranteed to fail.
      status: 'READY',
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.jobId ? { jobId: query.jobId } : {}),
      ...(query.source ? { source: query.source } : {}),
      ...(query.final ? { metadata: { path: ['final'], equals: true } } : {}),
      ...(query.kept ? { metadata: { path: ['kept'], equals: true } } : {}),
      ...(query.bin ? BIN_ROWS : {}),
      ...(query.toolId ? { job: { toolId: query.toolId } } : {}),
      // A convenience search over filenames, not an index-backed full-text
      // query — the same trade LogsService already makes.
      ...(query.q ? { filename: { contains: query.q, mode: 'insensitive' as const } } : {}),
    };

    const fetch = (cursor: string | undefined, take: number) =>
      this.prisma.client.artifact.findMany({
        where,
        // A secondary sort on id keeps the order total, so a cursor cannot land
        // between two rows that share a createdAt.
        orderBy: [{ [query.sort]: query.order }, { id: 'desc' }],
        take,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        include: { job: JOB_RELATION },
      });

    if (!query.bin) {
      const rows = await fetch(query.cursor, query.take + 1);
      const hasMore = rows.length > query.take;
      const page = hasMore ? rows.slice(0, query.take) : rows;
      return {
        artifacts: page.map((row) => toArtifactListItem(row)),
        nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
      };
    }

    // The Bin: pages are read until one is full, skipping finals and kept
    // files; the cursor is the last row *examined*, so nothing is re-read.
    const artifacts: ArtifactListItem[] = [];
    let cursor = query.cursor;
    for (;;) {
      const rows = await fetch(cursor, query.take + 1);
      const hasMore = rows.length > query.take;
      const page = hasMore ? rows.slice(0, query.take) : rows;
      for (const row of page) {
        const item = toArtifactListItem(row);
        if (item.expiresAt !== null) artifacts.push(item);
        if (artifacts.length === query.take) return { artifacts, nextCursor: row.id };
      }
      if (!hasMore) return { artifacts, nextCursor: null };
      cursor = page.at(-1)!.id;
    }
  }

  /** The detail view, including whether the bytes are still on disk. */
  async findOne(id: string): Promise<ArtifactDetail> {
    const artifact = await this.requireArtifact(id);
    return toArtifactDetail(artifact, await this.statOrNull(artifact));
  }

  /**
   * Re-reads the file's size and mtime and reconciles the recorded size.
   *
   * A missing file is reported, not thrown: the row is the thing the operator
   * can act on, and telling them it is dangling is more useful than a 404.
   */
  async refresh(id: string): Promise<RefreshArtifactResult> {
    const artifact = await this.requireArtifact(id);
    const disk = await this.statOrNull(artifact);

    if (!disk) {
      return {
        id,
        missing: true,
        bytes: Number(artifact.bytes),
        modifiedAt: null,
        reconciled: false,
      };
    }

    const reconciled = BigInt(disk.bytes) !== artifact.bytes;
    if (reconciled) {
      await this.prisma.client.artifact.update({
        where: { id },
        data: { bytes: BigInt(disk.bytes) },
      });
      this.logger.warn(
        `Artifact ${id} recorded ${artifact.bytes} bytes but holds ${disk.bytes}; corrected`,
      );
    }

    return {
      id,
      missing: false,
      bytes: disk.bytes,
      modifiedAt: disk.modifiedAt.toISOString(),
      reconciled,
    };
  }

  /**
   * Renames the display name only.
   *
   * `storageKey` is deliberately untouched: bytes never move, so a rename
   * cannot break a reference held by a finished job, and cannot be turned into
   * a way to write outside the storage root.
   */
  /**
   * Keep (or unkeep) files: `metadata.kept`, which every retention rule
   * checks first. Bulk, because the Bin is where it is pressed and a run
   * leaves a dozen files there.
   */
  async keep(ids: string[], kept: boolean, actor: string): Promise<{ updated: number }> {
    const rows = await this.prisma.client.artifact.findMany({ where: { id: { in: ids } }, select: { id: true, jobId: true, filename: true, metadata: true } });
    let updated = 0;
    for (const row of rows) {
      const metadata = { ...((row.metadata ?? {}) as Record<string, unknown>) };
      if (Boolean(metadata['kept']) === kept) continue;
      if (kept) {
        metadata['kept'] = true;
        metadata['keptAt'] = new Date().toISOString();
      } else {
        delete metadata['kept'];
        delete metadata['keptAt'];
      }
      await this.prisma.client.artifact.update({ where: { id: row.id }, data: { metadata: metadata as Prisma.InputJsonValue } });
      await this.audit(row.jobId, `Artifact "${row.filename}" ${kept ? 'kept' : 'returned to retention'} by ${actor}`);
      updated += 1;
    }
    return { updated };
  }

  /** Every file a run's jobs produced, kept — the run page's "Keep files". */
  async keepRun(workflowRunId: string, actor: string): Promise<{ updated: number }> {
    const rows = await this.prisma.client.artifact.findMany({
      where: { source: 'JOB', job: { nodeRun: { workflowRunId } } },
      select: { id: true },
    });
    if (rows.length === 0) return { updated: 0 };
    return this.keep(rows.map((row) => row.id), true, actor);
  }

  async rename(id: string, filename: string, actor: string): Promise<ArtifactDetail> {
    const artifact = await this.requireArtifact(id);
    const safeName = sanitizeFilename(filename);

    if (safeName === artifact.filename) {
      return toArtifactDetail(artifact, await this.statOrNull(artifact));
    }

    const updated = await this.prisma.client.artifact.update({
      where: { id },
      data: { filename: safeName },
      include: { job: JOB_RELATION },
    });

    await this.audit(
      artifact.jobId,
      `Artifact renamed from "${artifact.filename}" to "${safeName}" by ${actor}`,
    );

    return toArtifactDetail(updated, await this.statOrNull(updated));
  }

  /**
   * Marks the row DELETING, removes the bytes, then removes the row.
   *
   * An object store write cannot join a database transaction, so the three
   * steps cannot be made atomic — but they can be made recoverable. The
   * DELETING mark is what turns a crash midway into a state the reconciler can
   * finish, instead of a row pointing at nothing that the dashboard can never
   * clear.
   */
  async remove(id: string, actor: string): Promise<{ deleted: true }> {
    const artifact = await this.requireArtifact(id);

    await this.prisma.client.artifact.update({ where: { id }, data: { status: 'DELETING' } });
    await this.storage.forRow(artifact).delete(artifact.storageKey);
    // The poster a video tile generated lazily sits beside it under its own
    // key and has no row; left behind it is storage nothing can reach.
    await this.storage.forRow(artifact).delete(posterKeyOf(artifact.storageKey)).catch(() => undefined);
    await this.prisma.client.artifact.delete({ where: { id } });
    await this.audit(
      artifact.jobId,
      `Artifact "${artifact.filename}" (${artifact.bytes} bytes) deleted by ${actor}`,
    );

    return { deleted: true };
  }

  /**
   * One result per requested id. A batch never fails wholesale because one
   * member was already gone — selecting six files and losing all six to one
   * stale row would be the worse outcome.
   *
   * The objects go in one `deleteMany` rather than a delete per id. Against a
   * local disk that was a loop of unlinks; against a bucket it was up to 200
   * sequential network round-trips for one click.
   */
  async removeMany(ids: string[], actor: string): Promise<BulkDeleteResult> {
    const rows = await this.prisma.client.artifact.findMany({
      where: { id: { in: ids } },
      include: { job: JOB_RELATION },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));

    await this.prisma.client.artifact.updateMany({
      where: { id: { in: rows.map((row) => row.id) } },
      data: { status: 'DELETING' },
    });

    // Each file's lazily generated poster goes in the same batch. A poster that
    // was never made is a missing key, which a delete treats as done, and a
    // poster that fails to delete never holds its artifact's row back.
    // One batch per tier: an archived row's bytes are in a different store,
    // and asking the hot one to delete them would report success on nothing.
    const byTier = new Map<StorageAdapter, string[]>();
    for (const row of rows) {
      const adapter = this.storage.forRow(row);
      const keys = byTier.get(adapter) ?? [];
      keys.push(row.storageKey, posterKeyOf(row.storageKey));
      byTier.set(adapter, keys);
    }
    const deletions = (
      await Promise.all([...byTier.entries()].map(([adapter, keys]) => adapter.deleteMany(keys)))
    ).flat();
    const failedKeys = new Map(
      deletions.filter((d) => !d.deleted).map((d) => [d.key, d.error ?? 'Could not delete']),
    );

    const results: BulkDeleteResult['results'] = [];
    for (const id of ids) {
      const artifact = byId.get(id);
      if (!artifact) {
        results.push({ id, deleted: false, error: `Artifact ${id} not found` });
        continue;
      }

      const failure = failedKeys.get(artifact.storageKey);
      if (failure) {
        // The row stays DELETING, so the reconciler retries rather than the
        // operator being told it went and finding it still there.
        results.push({ id, deleted: false, error: failure });
        continue;
      }

      try {
        await this.prisma.client.artifact.delete({ where: { id } });
        await this.audit(
          artifact.jobId,
          `Artifact "${artifact.filename}" (${artifact.bytes} bytes) deleted by ${actor}`,
        );
        results.push({ id, deleted: true });
      } catch (cause) {
        results.push({
          id,
          deleted: false,
          error: cause instanceof Error ? cause.message : 'Could not delete',
        });
      }
    }

    return {
      results,
      deleted: results.filter((result) => result.deleted).length,
      failed: results.filter((result) => !result.deleted).length,
    };
  }

  /**
   * Everything the content route needs, from one row read and one stat.
   *
   * The route used to call `describeContent` and then `openStream`, each of
   * which did its own lookup — two database reads and two stats per request.
   * On a local disk that was wasteful; against a bucket it is four network
   * round-trips to serve one video seek. The handle carries the metadata and
   * defers only the byte transfer, so the range can be decided first and opened
   * once.
   *
   * The size comes from the store rather than the row: `Artifact.bytes` can
   * drift, and a wrong Content-Length breaks a download in a way a wrong number
   * in the UI does not.
   */
  async openContent(id: string): Promise<ContentHandle> {
    const artifact = await this.requireArtifact(id);
    const stored = await this.statOrNull(artifact);
    if (!stored) {
      throw new NotFoundException(`Artifact ${id} is recorded but its file is missing`);
    }

    return {
      filename: artifact.filename,
      mimeType: artifact.mimeType,
      size: stored.bytes,
      modifiedAt: stored.modifiedAt,
      open: (range?: ByteRange) => this.storage.forRow(artifact).read(artifact.storageKey, range),
    };
  }

  private async requireArtifact(id: string) {
    const artifact = await this.prisma.client.artifact.findUnique({
      where: { id },
      include: { job: JOB_RELATION },
    });
    if (!artifact) throw new NotFoundException(`Artifact ${id} not found`);
    return artifact;
  }

  /**
   * A missing object is an answer; a broken store is not.
   *
   * The adapter already returns null for "not there", so the only thing this
   * catch can see is a real fault — a refused connection, bad credentials, a
   * bucket that does not exist. Those are logged and reported as missing rather
   * than silently indistinguishable from a deleted file, which is what
   * swallowing every error made them.
   */
  private async statOrNull(row: { storageKey: string; backend: string; bucket: string }) {
    try {
      return await this.storage.forRow(row).stat(row.storageKey);
    } catch (cause) {
      this.logger.error(`Storage failed while reading ${row.storageKey}: ${String(cause)}`);
      return null;
    }
  }

  /**
   * Records a mutation to stored bytes as a JobEvent on the owning job, so it
   * shows up in the existing /logs viewer without a second trail to build and
   * query (docs/logging.md).
   *
   * JobEvent has no actor column, so the actor goes in the message. That is the
   * limit of what this can attribute — see docs/security.md.
   */
  private async audit(jobId: string | null, message: string): Promise<void> {
    // An uploaded file has no job to hang a JobEvent on (ADR 0020). The
    // application log is the honest place for it rather than an invented row.
    if (!jobId) {
      this.logger.log(message);
      return;
    }
    try {
      await this.prisma.client.jobEvent.create({
        data: { jobId, level: 'WARN', message },
      });
    } catch (cause) {
      // The file is already gone; losing the audit line must not turn a
      // completed deletion into a failed request.
      this.logger.error(`Could not record audit line for job ${jobId}: ${String(cause)}`);
    }
  }
}
