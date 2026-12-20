import { z } from 'zod';
import { artifactDtoSchema } from './artifact.js';
import { bulkDeleteIdsSchema, olderThanDaysSchema, purgeLimitSchema } from './purge.js';

/**
 * The six job states. Mirrored exactly by the Prisma `JobStatus` enum in
 * packages/db — keep the two in sync (the db-migrate skill checks this).
 *
 * RESERVED sits between QUEUED and RUNNING: the scheduler has atomically
 * claimed the job's resources but the worker has not picked it up yet. Without
 * that state, two jobs can both believe the same VRAM is free
 * (docs/resource-scheduler.md).
 */
export const JOB_STATUSES = [
  'QUEUED',
  'RESERVED',
  'RUNNING',
  /**
   * Parked at a human approval gate — never enqueued, holding no worker slot
   * and no reservation (ADR 0019). It becomes QUEUED when a decision arrives.
   */
  'WAITING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;

export const jobStatusSchema = z.enum(JOB_STATUSES);
export type JobStatus = z.infer<typeof jobStatusSchema>;

/** Statuses a job can no longer move out of. */
export const TERMINAL_JOB_STATUSES = [
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const satisfies readonly JobStatus[];

/**
 * A type guard, not a boolean. Narrowing matters at the call sites that hand
 * the result to something only accepting a terminal status — the purge filter,
 * for one, whose schema refuses RUNNING outright.
 */
export function isTerminalStatus(status: JobStatus): status is TerminalJobStatus {
  return (TERMINAL_JOB_STATUSES as readonly JobStatus[]).includes(status);
}

export type TerminalJobStatus = (typeof TERMINAL_JOB_STATUSES)[number];

export const jobEventLevelSchema = z.enum(['DEBUG', 'INFO', 'WARN', 'ERROR']);
export type JobEventLevel = z.infer<typeof jobEventLevelSchema>;

// ─── API payloads ────────────────────────────────────────────────────────────

export const createJobSchema = z.object({
  toolId: z.string().min(1),
  /** Validated a second time against the target tool's own inputSchema. */
  input: z.unknown(),
  priority: z.number().int().min(1).max(10).optional(),
  /**
   * Supplying the same key twice returns the original job instead of running
   * the tool again — the guard for tools with external side effects (§40).
   */
  idempotencyKey: z.string().min(1).max(200).optional(),
});
export type CreateJobInput = z.infer<typeof createJobSchema>;

export const listJobsQuerySchema = z.object({
  status: jobStatusSchema.optional(),
  toolId: z.string().optional(),
  take: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});
export type ListJobsQuery = z.infer<typeof listJobsQuerySchema>;

// ─── Bulk deletion ───────────────────────────────────────────────────────────

export const bulkDeleteJobsSchema = bulkDeleteIdsSchema;
export type BulkDeleteJobsInput = z.infer<typeof bulkDeleteJobsSchema>;

/**
 * "Delete every job matching this", rather than a list of ids.
 *
 * `status` is optional and, when given, must already be terminal — a purge
 * cannot be aimed at running work. Omitting it means *all* terminal statuses,
 * never "all statuses": a filter that quietly swept up a RUNNING job would
 * delete a row whose resource lease the ledger still holds.
 */
export const purgeJobsSchema = z.object({
  status: z.enum(TERMINAL_JOB_STATUSES).optional(),
  toolId: z.string().optional(),
  olderThanDays: olderThanDaysSchema,
  limit: purgeLimitSchema,
});
export type PurgeJobsInput = z.infer<typeof purgeJobsSchema>;

export const jobEventDtoSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  level: jobEventLevelSchema,
  message: z.string(),
  progress: z.number().int().min(0).max(100).nullable(),
  createdAt: z.iso.datetime(),
});
export type JobEventDto = z.infer<typeof jobEventDtoSchema>;

export const jobDtoSchema = z.object({
  id: z.string(),
  toolId: z.string(),
  status: jobStatusSchema,
  progress: z.number().int().min(0).max(100),
  input: z.unknown(),
  output: z.unknown().nullable(),
  /** See `nodeRunDtoSchema.metadata` — execution detail, not bindable output. */
  metadata: z.unknown().nullable(),
  error: z.string().nullable(),
  errorCode: z.string().nullable(),
  remediation: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
  priority: z.number().int().min(1).max(10),
  createdAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  /** Why the scheduler has not admitted this job yet. Null once it starts. */
  blockedReason: z.string().nullable(),
  /** When the scheduler may admit it — a held publisher's slot. Null when due. */
  scheduledFor: z.iso.datetime().nullable().default(null),
  /** Since when this job has been parked on an upstream outage (ADR 0028). */
  outageSince: z.iso.datetime().nullable().default(null),
  /**
   * The gateway job this one already handed work to, if any.
   *
   * Only the id, never the whole checkpoint: it is what tells the operator
   * that a retry collects a render rather than paying for a second one.
   */
  resumesGatewayJob: z.string().nullable().default(null),
  /**
   * The message from the most recent progress report, for the caption under
   * the progress bar.
   *
   * Derived from the job's event trail rather than stored on the row: it is a
   * presentation convenience, and a column would be a second place the same
   * fact lives. Absent on the list endpoint, which does not load events.
   */
  progressMessage: z.string().nullable().optional(),
  /** Set when this job is one node of a workflow run, null for a manual run. */
  nodeRunId: z.string().nullable(),
  workflowRunId: z.string().nullable(),
  nodeId: z.string().nullable(),
  artifacts: z.array(artifactDtoSchema).optional(),
  events: z.array(jobEventDtoSchema).optional(),
});
export type JobDto = z.infer<typeof jobDtoSchema>;

export const jobStatsSchema = z.object({
  QUEUED: z.number().int().nonnegative(),
  RESERVED: z.number().int().nonnegative(),
  RUNNING: z.number().int().nonnegative(),
  WAITING: z.number().int().nonnegative(),
  COMPLETED: z.number().int().nonnegative(),
  FAILED: z.number().int().nonnegative(),
  CANCELLED: z.number().int().nonnegative(),
});
export type JobStats = z.infer<typeof jobStatsSchema>;
