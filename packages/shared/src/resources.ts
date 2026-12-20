import { z } from 'zod';

/**
 * The lab's resource budget and what is currently claimed against it.
 *
 * Capacity is *declared*, not observed. A model that has been told to load but
 * has not allocated yet still reads as free VRAM, so admitting on a live
 * reading races with itself; admitting against a fixed budget cannot
 * (docs/resource-scheduler.md, ADR 0006).
 */
export const resourceCapacitySchema = z.object({
  cpuCores: z.number().nonnegative(),
  memoryMb: z.number().nonnegative(),
  vramMb: z.number().nonnegative(),
  /** Concurrent GPU jobs allowed, independent of VRAM. */
  gpuSlots: z.number().int().nonnegative(),
  /** How the numbers were arrived at, for the /system panel. */
  source: z.enum(['configured', 'detected', 'default']),
});
export type ResourceCapacity = z.infer<typeof resourceCapacitySchema>;

export const resourceUsageSchema = z.object({
  cpuCores: z.number().nonnegative(),
  memoryMb: z.number().nonnegative(),
  vramMb: z.number().nonnegative(),
  gpuSlots: z.number().int().nonnegative(),
});
export type ResourceUsage = z.infer<typeof resourceUsageSchema>;

export const EMPTY_USAGE: ResourceUsage = {
  cpuCores: 0,
  memoryMb: 0,
  vramMb: 0,
  gpuSlots: 0,
};

export const resourceLeaseDtoSchema = z.object({
  jobId: z.string(),
  toolId: z.string(),
  cpuCores: z.number().nonnegative(),
  memoryMb: z.number().nonnegative(),
  vramMb: z.number().nonnegative(),
  gpu: z.boolean(),
  acquiredAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type ResourceLeaseDto = z.infer<typeof resourceLeaseDtoSchema>;

export const resourceStateDtoSchema = z.object({
  capacity: resourceCapacitySchema,
  /** Sum of live leases — what the scheduler believes is spent. */
  reserved: resourceUsageSchema,
  available: resourceUsageSchema,
  leases: z.array(resourceLeaseDtoSchema),
  /** Jobs waiting on resources, with the reason each is blocked. */
  blocked: z.array(
    z.object({
      jobId: z.string(),
      toolId: z.string(),
      priority: z.number().int(),
      waitingMs: z.number().int().nonnegative(),
      reason: z.string(),
    }),
  ),
  /** Live machine readings, for comparison against the budget. Never used to admit. */
  observed: z
    .object({
      vramUsedMb: z.number().nonnegative(),
      vramTotalMb: z.number().nonnegative(),
      memoryUsedMb: z.number().nonnegative(),
      memoryTotalMb: z.number().nonnegative(),
      cpuPercent: z.number().min(0).max(100),
    })
    .nullable(),
});
export type ResourceStateDto = z.infer<typeof resourceStateDtoSchema>;

// ─── Worker pools ────────────────────────────────────────────────────────────

export const WORKER_STATUSES = ['idle', 'busy', 'error', 'offline'] as const;
export const workerStatusSchema = z.enum(WORKER_STATUSES);
export type WorkerStatus = z.infer<typeof workerStatusSchema>;

/**
 * One member of a worker pool, as the System page shows it.
 *
 * Derived, never stored: a worker *is* a credential with slots, and its status
 * is read from the ledger's live leases plus the credential's own last test.
 * A `Worker` table would be a second place the same fact lives, and it would
 * be the copy that goes stale when a worker dies (docs/adr/0018).
 */
export const workerDtoSchema = z.object({
  /** The credential's id — a worker is a credential. */
  id: z.string(),
  name: z.string(),
  pool: z.string(),
  provider: z.string(),
  status: workerStatusSchema,
  /** How many jobs may run here at once, and how many are. */
  slots: z.number().int().nonnegative(),
  inUse: z.number().int().nonnegative(),
  /** The jobs currently holding a slot on this worker. */
  jobIds: z.array(z.string()),
  /** From the credential's last connection test. */
  lastError: z.string().nullable(),
  lastTestedAt: z.iso.datetime().nullable(),
});
export type WorkerDto = z.infer<typeof workerDtoSchema>;

export const workerPoolDtoSchema = z.object({
  /** The pool key: a credential type, or `type:lane`. */
  pool: z.string(),
  /** Present when this is one lane of a laned pool (docs/adr/0021). */
  lane: z.string().optional(),
  laneLabel: z.string().optional(),
  /** The tools that draw from this pool, so an empty pool explains itself. */
  toolIds: z.array(z.string()),
  slots: z.number().int().nonnegative(),
  inUse: z.number().int().nonnegative(),
  workers: z.array(workerDtoSchema),
  /** Jobs queued specifically because this pool is full. */
  queued: z.number().int().nonnegative(),
});
export type WorkerPoolDto = z.infer<typeof workerPoolDtoSchema>;

/**
 * Flow's video capacity, as the System page shows it (docs/flow-throughput.md).
 *
 * Read from the gateway's `GET /flow/v1/limits` — which accounts are free or
 * rendering; there is no pacing — plus the lab's own completed Flow jobs.
 * Credits are a separate, slow read (`POST /system/flow/credits`): the gateway
 * loads every account's project page in a browser to find a balance.
 */
export const flowAccountCapacitySchema = z.object({
  account: z.string(),
  /** The Google address this account is signed in as, when the gateway knows it. */
  email: z.string().nullable().optional(),
  /** `ready` · `busy` (rendering - one clip at a time) · `flagged`. */
  state: z.string(),
  /** Signed in and not benched by Google. */
  usable: z.boolean(),
  /** Completed clips the lab attributed to this account. */
  completedLastHour: z.number().int().nonnegative(),
  completedToday: z.number().int().nonnegative(),
  /**
   * The last balance seen: the gateway reads it before and after every clip,
   * and on a manual credit read. Null until one has been read.
   */
  credits: z.number().int().nullable(),
  creditsAt: z.iso.datetime().nullable().optional(),
});
export type FlowAccountCapacity = z.infer<typeof flowAccountCapacitySchema>;

export const flowCapacityDtoSchema = z.object({
  /** The api-wrapper credential this was read through. */
  credentialId: z.string(),
  credentialName: z.string(),
  renderSecondsEstimate: z.number().nonnegative(),
  usableAccounts: z.number().int().nonnegative(),
  /** Accounts that can start a clip right now. */
  remainingNow: z.number().int().nonnegative(),
  /** In the gateway's queue, and rendering, right now. */
  queued: z.number().int().nonnegative(),
  rendering: z.number().int().nonnegative(),
  /**
   * What the accounts can do, sustained: every usable account rendering back
   * to back (no pacing), at the recent average render time.
   */
  estimatedPerHour: z.number().nonnegative(),
  /** Completed Flow clips across the lab, from its own job history. */
  completedLastHour: z.number().int().nonnegative(),
  completedToday: z.number().int().nonnegative(),
  accounts: z.array(flowAccountCapacitySchema),
  /**
   * The last credit read: the total across accounts, and when. Null until one
   * is asked for. `pending` while a read is in flight — the read drives a
   * browser through every account and can take minutes, so it runs in the
   * background and the next poll of this document carries the answer.
   */
  credits: z
    .object({
      total: z.number().int().nullable(),
      complete: z.boolean(),
      readAt: z.iso.datetime().nullable(),
      pending: z.boolean(),
    })
    .nullable(),
  readAt: z.iso.datetime(),
  /**
   * Whether the gateway answered this read. False means the numbers above
   * are defaults, not a reading — the tunnel was down, or the gateway was —
   * and the panel should say "gateway away" rather than "0 accounts usable".
   * The lab's own counts (completed today, last hour) are real either way.
   */
  reachable: z.boolean().default(true),
});
export type FlowCapacityDto = z.infer<typeof flowCapacityDtoSchema>;
