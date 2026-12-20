import { z } from 'zod';
import { diskMetricsSchema } from './system.js';

/**
 * What the overview's header answers in one round trip: how much this lab has
 * made, and how much of it lately. Counted in Postgres, never from Redis.
 */
export const productionSummarySchema = z.object({
  videos: z.object({
    total: z.number().int(),
    /** Marked as a run's deliverable — the stitched cartoon, not its scenes. */
    finals: z.number().int(),
    last7d: z.number().int(),
    /** Videos finished per day, last 14 days, oldest first. */
    daily: z.array(z.number().int()),
  }),
  images: z.object({ total: z.number().int(), last7d: z.number().int() }),
  audio: z.object({ total: z.number().int(), last7d: z.number().int() }),
  workflows: z.object({
    total: z.number().int(),
    scheduled: z.number().int(),
    /** Ran at least once in the last 7 days. */
    active7d: z.number().int(),
  }),
  runs: z.object({
    last7d: z.number().int(),
    failed7d: z.number().int(),
    finishedToday: z.number().int(),
    running: z.number().int(),
    /** Runs started per day, last 14 days, oldest first. */
    daily: z.array(z.number().int()),
  }),
  posts: z.object({ total: z.number().int(), last7d: z.number().int(), daily: z.array(z.number().int()) }),
  jobs: z.object({ running: z.number().int(), queued: z.number().int(), waiting: z.number().int(), failed24h: z.number().int() }),
  generatedAt: z.string(),
});
export type ProductionSummary = z.infer<typeof productionSummarySchema>;

/**
 * What the lab is holding, and where.
 *
 * A row's `backend` is the tier that holds its bytes (`docs/storage.md`), so
 * grouping on it *is* the hot-versus-archive split — there is nothing to infer.
 * The Bin is counted separately because those files are already on a clock and
 * the number worth seeing is "this much frees itself by tomorrow".
 *
 * Every byte count is a plain number. `Artifact.bytes` is a `BigInt` in
 * Postgres — a 2 GB video is an ordinary artifact — and a `BigInt` does not
 * survive `JSON.stringify`, so it is converted at the edge rather than left to
 * throw on the way out.
 */
export const storageTierSchema = z.object({
  /** The `Artifact.backend` value — `s3`, `google-drive`, `local`. */
  backend: z.string(),
  /** What to call it on screen. */
  label: z.string(),
  /** Whether this is the live store or somewhere files are moved to. */
  archive: z.boolean(),
  bytes: z.number().nonnegative(),
  count: z.number().int().nonnegative(),
});
export type StorageTier = z.infer<typeof storageTierSchema>;

export const storageStatusSchema = z.object({
  tiers: z.array(storageTierSchema),
  total: z.object({ bytes: z.number().nonnegative(), count: z.number().int().nonnegative() }),
  /** Files of a failed or cancelled run, or a node test: deleted on their own clock. */
  bin: z.object({ bytes: z.number().nonnegative(), count: z.number().int().nonnegative() }),
  /** Null until a Google Drive credential is connected; the archive tier is optional. */
  archive: z
    .object({ connected: z.boolean(), credentialName: z.string().nullable(), afterDays: z.number().int() })
    .nullable(),
  disks: z.array(diskMetricsSchema),
  generatedAt: z.string(),
});
export type StorageStatus = z.infer<typeof storageStatusSchema>;

/**
 * The Google Drive account behind the archive tier, as the Overview shows it.
 *
 * The credential's scope is `drive.file`: the lab sees the account's quota
 * and the one folder it created, never the operator's other folders. So the
 * folder's contents come from the lab's own rows (what it wrote there), and
 * the only Drive request is the quota read, cached for minutes — Drive allows
 * about two requests a second and the archive sweep needs them more.
 */
export const driveOverviewSchema = z.object({
  /** False when no Google Drive credential exists at all; the card is not shown. */
  configured: z.boolean(),
  connected: z.boolean(),
  credentialName: z.string().nullable(),
  /** Null when Drive could not be asked; `notice` says why. */
  account: z
    .object({
      email: z.string().nullable(),
      quota: z.object({
        used: z.number().nonnegative(),
        /** Null for an unlimited (Workspace) account. */
        total: z.number().nonnegative().nullable(),
        inDrive: z.number().nonnegative(),
        inTrash: z.number().nonnegative(),
      }),
    })
    .nullable(),
  notice: z.string().nullable(),
  folder: z.object({
    id: z.string().nullable(),
    name: z.string(),
    url: z.string().nullable(),
    bytes: z.number().nonnegative(),
    count: z.number().int().nonnegative(),
    /** The folder's contents by their first key segment — `artifacts`, `uploads`. */
    groups: z.array(z.object({ name: z.string(), bytes: z.number().nonnegative(), count: z.number().int().nonnegative() })),
  }),
  readAt: z.string(),
});
export type DriveOverview = z.infer<typeof driveOverviewSchema>;
