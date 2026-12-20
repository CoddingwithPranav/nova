import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@homelab/db';
import type { StorageAdapter } from '@homelab/tool-sdk';
import { ARTIFACT_PREFIX, UPLOAD_PREFIX, type StorageResolver } from '@homelab/storage';
import {
  STORAGE_CLEANUP_CATEGORIES,
  type StorageCleanupCategory,
  type StorageCleanupInput,
  type StorageCleanupPreview,
  type StorageCleanupResult,
} from '@homelab/shared';
import { STORAGE_RESOLVER } from './storage-resolver.provider.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ArtifactsService } from './artifacts.service.js';
import { IntermediateSweeper } from './intermediate-sweeper.service.js';
import { expiresAtOf } from './intermediates.js';
import { posterKeyOf } from './posters.service.js';

/**
 * Settings → Storage → Clean up: the space nothing wants back.
 *
 * Preview, then purge — the two-step every filter-shaped delete in the lab
 * uses (`POST /jobs/purge/preview`), because nobody has seen the rows. The
 * preview's whole purpose is the byte count: "this will free 3.2 GB" is the
 * sentence the button exists to say.
 *
 * Four categories, each its own risk, each its own switch (the schema in
 * `packages/shared/src/purge.ts` says what each means). What is never touched,
 * in any of them: a `kept` file, the final of a live post, an upload, or
 * anything under a run that is still going. The rows-and-bytes categories all
 * delete through `ArtifactsService.removeMany`, which already takes the
 * poster, batches, and leaves a row DELETING on failure for the reconciler.
 *
 * `orphanedObjects` is the one category that is bytes with *no* row, so it is
 * the one that deletes through the adapter directly — there is no row to
 * mark. It is also the one place a mistake would be unrecoverable, so an
 * object is an orphan only if neither it nor the artifact it is the poster of
 * has a row.
 */

/** How many objects one listing page asks for, and how many rows one page reads. */
const PAGE = 1000;
const DELETE_BATCH = 200;

/** A cleanup lists the whole store; past this many objects it stops and says so. */
const MAX_OBJECTS_SCANNED = 200_000;

type Category = StorageCleanupCategory;

interface Plan {
  /** Artifact rows to delete, by category. */
  rows: Map<Category, Array<{ id: string; bytes: number }>>;
  /** Raw object keys with no row, with their sizes. */
  orphans: Array<{ key: string; bytes: number }>;
  /** True when the object listing hit `MAX_OBJECTS_SCANNED` and stopped early. */
  truncated: boolean;
}

@Injectable()
export class StorageCleanupService {
  private readonly logger = new Logger(StorageCleanupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly artifacts: ArtifactsService,
    private readonly sweeper: IntermediateSweeper,
    @Inject(STORAGE_RESOLVER) private readonly resolver: StorageResolver,
  ) {}

  /**
   * Orphan detection is a hot-tier question. An archive tier holds only what
   * the sweeper copied there, row already pointing at it — nothing in it can
   * be an orphan, and listing a Drive at two requests a second to prove that
   * would take an afternoon.
   */
  private get storage(): StorageAdapter {
    return this.resolver.hot();
  }

  async preview(input: StorageCleanupInput, now = new Date()): Promise<StorageCleanupPreview> {
    const plan = await this.plan(input, now);
    const categories = {} as StorageCleanupPreview['categories'];
    let totalCount = 0;
    let totalBytes = 0;
    for (const category of STORAGE_CLEANUP_CATEGORIES) {
      if (!input.categories.includes(category)) continue;
      const entries = category === 'orphanedObjects' ? plan.orphans : (plan.rows.get(category) ?? []);
      const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
      categories[category] = { count: entries.length, bytes };
      totalCount += entries.length;
      totalBytes += bytes;
    }
    return { categories, totalCount, totalBytes };
  }

  async purge(input: StorageCleanupInput, now = new Date()): Promise<StorageCleanupResult> {
    const plan = await this.plan(input, now);
    let deleted = 0;
    let failed = 0;
    let freedBytes = 0;
    let budget = input.limit;

    // Rows first, through the one deletion path that knows about posters and
    // the reconciler's contract.
    for (const category of STORAGE_CLEANUP_CATEGORIES) {
      if (category === 'orphanedObjects' || !input.categories.includes(category)) continue;
      const entries = (plan.rows.get(category) ?? []).slice(0, budget);
      const bytesOf = new Map(entries.map((entry) => [entry.id, entry.bytes]));
      for (let start = 0; start < entries.length; start += DELETE_BATCH) {
        const batch = entries.slice(start, start + DELETE_BATCH).map((entry) => entry.id);
        const result = await this.artifacts.removeMany(batch, `storage cleanup (${category})`);
        deleted += result.deleted;
        failed += result.failed;
        for (const row of result.results) if (row.deleted) freedBytes += bytesOf.get(row.id) ?? 0;
      }
      budget -= entries.length;
      if (budget <= 0) break;
    }

    // Then the bytes with no row, straight through the adapter.
    if (budget > 0 && input.categories.includes('orphanedObjects')) {
      const orphans = plan.orphans.slice(0, budget);
      const bytesOf = new Map(orphans.map((entry) => [entry.key, entry.bytes]));
      for (let start = 0; start < orphans.length; start += DELETE_BATCH) {
        const results = await this.storage.deleteMany(orphans.slice(start, start + DELETE_BATCH).map((entry) => entry.key));
        for (const result of results) {
          if (result.deleted) {
            deleted += 1;
            freedBytes += bytesOf.get(result.key) ?? 0;
          } else {
            failed += 1;
          }
        }
      }
    }

    const planned = plan.orphans.length + [...plan.rows.values()].reduce((sum, list) => sum + list.length, 0);
    const hasMore = plan.truncated || planned > input.limit;
    this.logger.log(`Storage cleanup: deleted ${deleted}, failed ${failed}, freed ${freedBytes} bytes${hasMore ? ', more remains' : ''}`);
    return { deleted, freedBytes, failed, hasMore };
  }

  private async plan(input: StorageCleanupInput, now: Date): Promise<Plan> {
    const rows = new Map<Category, Array<{ id: string; bytes: number }>>();
    const wants = (category: Category) => input.categories.includes(category);

    if (wants('expiredBin') || wants('staleIntermediates') || wants('unreferenced')) {
      const { protectedIds } = await this.sweeper.protection();

      if (wants('staleIntermediates')) {
        // Exactly the timer's own list, which already applies every grace
        // period and the protection set — just now instead of in ten minutes.
        const ids = await this.sweeper.collectIntermediates(now);
        rows.set('staleIntermediates', await this.sizes(ids));
      }

      if (wants('expiredBin')) {
        rows.set('expiredBin', await this.expiredBin(now, protectedIds));
      }

      if (wants('unreferenced')) {
        rows.set('unreferenced', await this.unreferenced(now, input.unreferencedOlderThanHours, protectedIds));
      }
    }

    const { orphans, truncated } = wants('orphanedObjects') ? await this.orphans() : { orphans: [], truncated: false };
    return { rows, orphans, truncated };
  }

  /** Bin rows whose clock has run out — the sweeper's rule, applied now. */
  private async expiredBin(now: Date, protectedIds: Set<string>): Promise<Array<{ id: string; bytes: number }>> {
    const client = this.prisma.client;
    const found: Array<{ id: string; bytes: number }> = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await client.artifact.findMany({
        where: {
          source: 'JOB',
          status: 'READY',
          job: {
            OR: [
              { nodeRun: { run: { status: { in: ['FAILED', 'CANCELLED'] } } } },
              { nodeRunId: null, testWorkflowId: { not: null } },
            ],
          },
        },
        select: {
          id: true,
          bytes: true,
          metadata: true,
          job: { select: { finishedAt: true, testWorkflowId: true, nodeRunId: true, nodeRun: { select: { workflowRunId: true, run: { select: { status: true, finishedAt: true } } } } } },
        },
        orderBy: { id: 'asc' },
        take: PAGE,
        skip: cursor ? 1 : 0,
        cursor: cursor ? { id: cursor } : undefined,
      });
      if (page.length === 0) break;
      cursor = page[page.length - 1]!.id;
      for (const row of page) {
        if (protectedIds.has(row.id)) continue;
        const metadata = (row.metadata ?? {}) as { kept?: unknown; final?: unknown };
        const test = !row.job?.nodeRunId && !!row.job?.testWorkflowId;
        const run = row.job?.nodeRun?.run ?? null;
        // `expiresAtOf` is the one clock (ADR 0027): a null is "not a Bin
        // item", a date is when it goes. Expired means that date has passed.
        const expiresAt = expiresAtOf({
          final: metadata.final === true,
          kept: metadata.kept === true,
          runId: row.job?.nodeRun?.workflowRunId ?? null,
          runStatus: run?.status ?? null,
          finishedAt: test ? (row.job?.finishedAt ?? null) : (run?.finishedAt ?? null),
          test,
        });
        if (expiresAt && expiresAt.getTime() <= now.getTime()) {
          found.push({ id: row.id, bytes: Number(row.bytes) });
        }
      }
      if (page.length < PAGE) break;
    }
    return found;
  }

  /**
   * READY job artifacts whose job is gone and that nothing names.
   *
   * A history purge detaches an artifact rather than deleting it (the bytes
   * must outlive the row that made them), which is right — and leaves a file
   * that is now findable only from the Files page. Old enough, and named by
   * no post, approval, final or kept flag, it is the largest thing this button
   * can reclaim.
   */
  private async unreferenced(
    now: Date,
    olderThanHours: number,
    protectedIds: Set<string>,
  ): Promise<Array<{ id: string; bytes: number }>> {
    const before = new Date(now.getTime() - olderThanHours * 3_600_000);
    const where: Prisma.ArtifactWhereInput = {
      source: 'JOB',
      status: 'READY',
      jobId: null,
      createdAt: { lt: before },
    };
    const found: Array<{ id: string; bytes: number }> = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.prisma.client.artifact.findMany({
        where,
        select: { id: true, bytes: true, metadata: true },
        orderBy: { id: 'asc' },
        take: PAGE,
        skip: cursor ? 1 : 0,
        cursor: cursor ? { id: cursor } : undefined,
      });
      if (page.length === 0) break;
      cursor = page[page.length - 1]!.id;
      for (const row of page) {
        if (protectedIds.has(row.id)) continue;
        const metadata = (row.metadata ?? {}) as { kept?: unknown; final?: unknown };
        // A detached final is still a final — it was, or is, somebody's result.
        if (metadata.kept === true || metadata.final === true) continue;
        found.push({ id: row.id, bytes: Number(row.bytes) });
      }
      if (page.length < PAGE) break;
    }
    return found;
  }

  /**
   * Objects in the store with no row — under the artifact and upload prefixes
   * only, so a bucket shared with anything else is left alone.
   *
   * A poster is `<key>.poster.jpg` beside its artifact and has no row of its
   * own; it is an orphan only if its *parent* has no row. Without that rule
   * every live poster in the lab would be deleted on the first click.
   */
  private async orphans(): Promise<{ orphans: Array<{ key: string; bytes: number }>; truncated: boolean }> {
    const known = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await this.prisma.client.artifact.findMany({
        select: { id: true, storageKey: true },
        orderBy: { id: 'asc' },
        take: PAGE,
        skip: cursor ? 1 : 0,
        cursor: cursor ? { id: cursor } : undefined,
      });
      if (page.length === 0) break;
      cursor = page[page.length - 1]!.id;
      for (const row of page) {
        known.add(row.storageKey);
        known.add(posterKeyOf(row.storageKey));
      }
      if (page.length < PAGE) break;
    }

    const orphans: Array<{ key: string; bytes: number }> = [];
    let scanned = 0;
    let truncated = false;
    for (const prefix of [`${ARTIFACT_PREFIX}/`, `${UPLOAD_PREFIX}/`]) {
      let objectCursor: string | undefined;
      for (;;) {
        const page = await this.storage.list(prefix, { limit: PAGE, ...(objectCursor ? { cursor: objectCursor } : {}) });
        for (const object of page.objects) {
          scanned += 1;
          if (!known.has(object.key)) orphans.push({ key: object.key, bytes: object.bytes });
        }
        if (scanned >= MAX_OBJECTS_SCANNED) {
          truncated = true;
          break;
        }
        if (!page.cursor) break;
        objectCursor = page.cursor;
      }
      if (truncated) break;
    }
    return { orphans, truncated };
  }

  private async sizes(ids: string[]): Promise<Array<{ id: string; bytes: number }>> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.client.artifact.findMany({ where: { id: { in: ids } }, select: { id: true, bytes: true } });
    return rows.map((row) => ({ id: row.id, bytes: Number(row.bytes) }));
  }
}
