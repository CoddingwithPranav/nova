import { z } from 'zod';
import { jobStatusSchema } from './job.js';
import { nodeRunStatusSchema, workflowRunStatusSchema } from './workflow.js';
import { toolHealthStatusSchema } from './tool.js';

/**
 * The platform event vocabulary.
 *
 * Every meaningful lifecycle transition is published to one Redis channel by
 * whichever process caused it, and the API bridges that channel to SSE. One
 * union, one channel: a future notifier, chat integration, or orchestrator
 * subscribes to the same stream the dashboard already uses (docs/events.md).
 */

// ─── Jobs ────────────────────────────────────────────────────────────────────

export const jobProgressEventSchema = z.object({
  type: z.literal('job.progress'),
  jobId: z.string(),
  progress: z.number().int().min(0).max(100),
  message: z.string().optional(),
});

export const jobStatusEventSchema = z.object({
  type: z.literal('job.status'),
  jobId: z.string(),
  toolId: z.string(),
  status: jobStatusSchema,
  error: z.string().nullable().optional(),
  /** Present when this job is a workflow node rather than a manual run. */
  workflowRunId: z.string().nullable().optional(),
  nodeId: z.string().nullable().optional(),
});

// ─── Workflows ───────────────────────────────────────────────────────────────

export const workflowRunEventSchema = z.object({
  type: z.literal('workflow.run'),
  workflowRunId: z.string(),
  workflowId: z.string(),
  status: workflowRunStatusSchema,
  error: z.string().nullable().optional(),
});

export const nodeRunEventSchema = z.object({
  type: z.literal('workflow.node'),
  workflowRunId: z.string(),
  nodeId: z.string(),
  toolId: z.string(),
  status: nodeRunStatusSchema,
  jobId: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});

// ─── Resources ───────────────────────────────────────────────────────────────

export const resourceEventSchema = z.object({
  type: z.literal('resource.changed'),
  action: z.enum(['reserved', 'released']),
  jobId: z.string(),
  vramMb: z.number().nonnegative(),
  memoryMb: z.number().nonnegative(),
  cpuCores: z.number().nonnegative(),
});

// ─── Tools ───────────────────────────────────────────────────────────────────

export const toolHealthEventSchema = z.object({
  type: z.literal('tool.health'),
  toolId: z.string(),
  status: toolHealthStatusSchema,
  message: z.string().nullable().optional(),
});

// ─── Gateway accounts ────────────────────────────────────────────────────────

/** An account's standing or its automatic recovery moved (docs/account-recovery.md). */
export const accountStatusEventSchema = z.object({
  type: z.literal('account.status'),
  credentialId: z.string(),
  provider: z.string(),
  account: z.string(),
  /** The recovery's state after the change, when the recovery made it. */
  state: z.string().nullable().optional(),
});

export const platformEventSchema = z.discriminatedUnion('type', [
  jobProgressEventSchema,
  jobStatusEventSchema,
  workflowRunEventSchema,
  nodeRunEventSchema,
  resourceEventSchema,
  toolHealthEventSchema,
  accountStatusEventSchema,
]);
export type PlatformEvent = z.infer<typeof platformEventSchema>;

/**
 * Kept as an alias: the dashboard's stream hook was written against this name
 * while jobs were the only event source.
 */
export type JobStreamEvent = PlatformEvent;

/** Redis pub/sub channel every producer publishes to and the API bridges to SSE. */
export const JOB_EVENTS_CHANNEL = 'homelab:job-events';

/** Redis key holding the cancel flag for a running job. */
export function cancelKey(jobId: string): string {
  return `homelab:cancel:${jobId}`;
}

/** Per-run advance lock, so two orchestrator passes cannot interleave. */
export function workflowRunLockKey(workflowRunId: string): string {
  return `homelab:wf-lock:${workflowRunId}`;
}

/** Scheduler leader lock — only one process admits jobs, however many run. */
export const SCHEDULER_LEADER_KEY = 'homelab:scheduler-leader';
