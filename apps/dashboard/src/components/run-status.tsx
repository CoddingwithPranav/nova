import type { WorkflowRunStatus } from '@homelab/shared';

/**
 * Run states, reusing the job-state palette exactly.
 *
 * A run and a job are different objects but the same vocabulary — "running" is
 * one colour in this product, wherever it appears.
 */
export const RUN_STATE_STYLES: Record<
  WorkflowRunStatus,
  { dot: string; text: string; label: string }
> = {
  QUEUED: { dot: 'bg-state-queued', text: 'text-state-queued', label: 'Queued' },
  RUNNING: { dot: 'bg-state-running', text: 'text-state-running', label: 'Running' },
  COMPLETED: { dot: 'bg-state-completed', text: 'text-state-completed', label: 'Completed' },
  FAILED: { dot: 'bg-state-failed', text: 'text-state-failed', label: 'Failed' },
  CANCELLED: { dot: 'bg-state-cancelled', text: 'text-state-cancelled', label: 'Cancelled' },
};
