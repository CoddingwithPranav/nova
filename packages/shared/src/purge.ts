import { z } from 'zod';

/**
 * The shapes shared by every bulk deletion in the lab — artifacts, jobs,
 * workflow runs and log entries.
 *
 * Two different acts, deliberately kept apart:
 *
 *   **Bulk delete** takes explicit ids. The operator has seen every row it will
 *   remove, so it needs no preview and reports per-id, because one bad member
 *   must not fail the batch.
 *
 *   **Purge** takes a *filter*. Nobody has seen the rows, so it is a two-step:
 *   `preview` answers "how many match" and the delete itself is capped and
 *   batched. A filter that matches a year of history is exactly the case a
 *   single `deleteMany` handles badly.
 */

/** One row per requested id, so a batch never fails wholesale on one bad member. */
export const bulkDeleteResultSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      deleted: z.boolean(),
      error: z.string().optional(),
    }),
  ),
  deleted: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
export type BulkDeleteResult = z.infer<typeof bulkDeleteResultSchema>;

/**
 * The id list every bulk delete accepts.
 *
 * Capped at 200 for the same reason the artifact bulk delete is: the request
 * is a single transaction against a small machine, and a UI that can select
 * more than a screenful can page its deletes.
 */
export const bulkDeleteIdsSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(200),
});
export type BulkDeleteIdsInput = z.infer<typeof bulkDeleteIdsSchema>;

/**
 * How much a purge may remove in one request.
 *
 * A ceiling rather than "everything matching": the caller gets `hasMore` back
 * and asks again. That keeps each transaction bounded on a 12 GB box and keeps
 * the request inside a proxy's read timeout.
 */
export const PURGE_LIMIT_MAX = 5000;

/** How many rows one transaction inside a purge touches. */
export const PURGE_BATCH_SIZE = 500;

export const purgeLimitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(PURGE_LIMIT_MAX)
  .default(PURGE_LIMIT_MAX);

/**
 * Age in days, exclusive of "today".
 *
 * Days rather than a timestamp because that is what an operator means — "clear
 * anything older than a week" — and because a client-supplied instant invites
 * clock-skew arguments the feature does not need.
 */
export const olderThanDaysSchema = z.coerce.number().int().min(0).max(3650).optional();

/** What `…/purge/preview` answers: the count the confirmation dialog shows. */
export const purgePreviewSchema = z.object({
  matched: z.number().int().nonnegative(),
});
export type PurgePreview = z.infer<typeof purgePreviewSchema>;

/**
 * What a purge answers.
 *
 * `hasMore` is true when the filter still matches rows the limit stopped short
 * of — the signal for the dashboard to offer "run it again" rather than
 * pretend the history is now empty.
 */
export const purgeResultSchema = z.object({
  deleted: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type PurgeResult = z.infer<typeof purgeResultSchema>;

/** Turns `olderThanDays` into the cut-off a `lt` filter wants. */
export function cutoffFor(olderThanDays: number | undefined, now: Date = new Date()): Date | undefined {
  if (olderThanDays === undefined) return undefined;
  return new Date(now.getTime() - olderThanDays * 24 * 60 * 60 * 1000);
}

// ─── Storage cleanup (Settings → Storage) ─────────────────────────────────────

/**
 * What the cleanup may remove. Each is its own switch, because they are
 * different risks:
 *
 * - `orphanedObjects` — bytes in the store that no row points at. Invisible on
 *   the Files page, unreachable by any delete, never seen by the reconciler
 *   (it reads rows). Pure waste; nothing can want them.
 * - `expiredBin` — rows whose Bin clock has run out (`expiresAtOf`) that the
 *   ten-minute sweeper has not reached yet. Same rule, sooner.
 * - `staleIntermediates` — the scene clips, frames and unmixed tracks of a
 *   *completed* gated run, which ADR 0027 already deletes; this catches the
 *   ones a sweeper that was off or restarting left behind.
 * - `unreferenced` — a READY artifact whose job is gone *and* that no post,
 *   approval or kept flag names. Detached by a history purge and then
 *   forgotten; the most likely to be large and the most likely to be missed.
 *
 * Never touched by any of them: `metadata.kept`, the final of a LIVE post, an
 * upload (`source: UPLOAD`), or anything under a run that is still going.
 */
export const STORAGE_CLEANUP_CATEGORIES = ['orphanedObjects', 'expiredBin', 'staleIntermediates', 'unreferenced'] as const;
export type StorageCleanupCategory = (typeof STORAGE_CLEANUP_CATEGORIES)[number];

export const storageCleanupSchema = z.object({
  categories: z.array(z.enum(STORAGE_CLEANUP_CATEGORIES)).min(1),
  /**
   * How old an `unreferenced` artifact must be before it counts. A day by
   * default: a file whose job was deleted a minute ago may be one the operator
   * is about to re-attach.
   */
  unreferencedOlderThanHours: z.coerce.number().int().min(1).max(24 * 90).default(24),
  limit: purgeLimitSchema,
});
export type StorageCleanupInput = z.infer<typeof storageCleanupSchema>;

/** Per category: how many, and how many bytes — the number the button exists to show. */
export const storageCleanupPreviewSchema = z.object({
  categories: z.record(
    z.enum(STORAGE_CLEANUP_CATEGORIES),
    z.object({ count: z.number().int().nonnegative(), bytes: z.number().nonnegative() }),
  ),
  totalCount: z.number().int().nonnegative(),
  totalBytes: z.number().nonnegative(),
});
export type StorageCleanupPreview = z.infer<typeof storageCleanupPreviewSchema>;

export const storageCleanupResultSchema = z.object({
  deleted: z.number().int().nonnegative(),
  freedBytes: z.number().nonnegative(),
  failed: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type StorageCleanupResult = z.infer<typeof storageCleanupResultSchema>;
