import { z } from 'zod';
import { jobEventLevelSchema, jobStatusSchema } from './job.js';
import { bulkDeleteIdsSchema, olderThanDaysSchema, purgeLimitSchema } from './purge.js';

/**
 * The structured log query. Every job event carries the correlation fields
 * needed to answer "what did this workflow do", so the log viewer is a filter
 * over one table rather than a search across process output
 * (docs/logging.md).
 */
export const logQuerySchema = z.object({
  workflowId: z.string().optional(),
  workflowRunId: z.string().optional(),
  nodeId: z.string().optional(),
  toolId: z.string().optional(),
  jobId: z.string().optional(),
  level: jobEventLevelSchema.optional(),
  status: jobStatusSchema.optional(),
  /** Free-text match against the message. */
  q: z.string().max(200).optional(),
  since: z.iso.datetime().optional(),
  until: z.iso.datetime().optional(),
  take: z.coerce.number().int().min(1).max(500).default(200),
  cursor: z.string().optional(),
});
export type LogQuery = z.infer<typeof logQuerySchema>;

export const logEntryDtoSchema = z.object({
  id: z.string(),
  createdAt: z.iso.datetime(),
  level: jobEventLevelSchema,
  message: z.string(),
  progress: z.number().int().nullable(),
  jobId: z.string(),
  toolId: z.string(),
  jobStatus: jobStatusSchema,
  durationMs: z.number().int().nonnegative().nullable(),
  workflowId: z.string().nullable(),
  workflowRunId: z.string().nullable(),
  nodeId: z.string().nullable(),
});
export type LogEntryDto = z.infer<typeof logEntryDtoSchema>;

export const logPageSchema = z.object({
  entries: z.array(logEntryDtoSchema),
  nextCursor: z.string().nullable(),
});
export type LogPage = z.infer<typeof logPageSchema>;

// ─── Bulk deletion of log entries ────────────────────────────────────────────

export const bulkDeleteLogsSchema = bulkDeleteIdsSchema;
export type BulkDeleteLogsInput = z.infer<typeof bulkDeleteLogsSchema>;

/**
 * "Clear every log line matching this."
 *
 * The only one of the three purges with no status restriction, because a log
 * entry is inert: it holds no queue entry, no lease and no bytes. Deleting the
 * DEBUG chatter of a job that is still running loses nothing but noise, which
 * is exactly the case this exists for — DEBUG lines are the bulk of the table.
 *
 * The filter deliberately mirrors `logQuerySchema` minus its paging, so what
 * the viewer is showing and what a purge removes are described the same way.
 */
export const purgeLogsSchema = z.object({
  workflowId: z.string().optional(),
  workflowRunId: z.string().optional(),
  nodeId: z.string().optional(),
  toolId: z.string().optional(),
  jobId: z.string().optional(),
  level: jobEventLevelSchema.optional(),
  status: jobStatusSchema.optional(),
  q: z.string().max(200).optional(),
  olderThanDays: olderThanDaysSchema,
  limit: purgeLimitSchema,
});
export type PurgeLogsInput = z.infer<typeof purgeLogsSchema>;
