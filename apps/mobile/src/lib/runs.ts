import type { NodeRunDto, WorkflowRunDto, WorkflowRunStatus } from '@homelab/shared';

import { humanize } from './format';

/** The Runs screen's filters, in the order the chips show them. Null is "All". */
export const RUN_FILTERS: readonly { status: WorkflowRunStatus | null; label: string }[] = [
  { status: null, label: 'All' },
  { status: 'RUNNING', label: 'Running' },
  { status: 'FAILED', label: 'Failed' },
  { status: 'COMPLETED', label: 'Completed' },
  { status: 'QUEUED', label: 'Queued' },
  { status: 'CANCELLED', label: 'Cancelled' },
];

export const RUN_STATUS_LABEL: Record<WorkflowRunStatus, string> = {
  QUEUED: 'Queued',
  RUNNING: 'Running',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
};

/** A node as a person reads it: the label the graph gave it, else its tool. */
export function nodeName(node: Pick<NodeRunDto, 'nodeId' | 'toolId'>, run?: Pick<WorkflowRunDto, 'graph'>): string {
  const label = run?.graph?.nodes.find((each) => each.id === node.nodeId)?.label;
  return label?.trim() || humanize(node.toolId);
}

/** The nodes that failed, and the first line of the first error — what a failed card says. */
export function failureOf(run: Pick<WorkflowRunDto, 'nodeRuns' | 'error' | 'graph'>): { nodes: string[]; reason: string | null } {
  const failed = (run.nodeRuns ?? []).filter((node) => node.status === 'FAILED');
  const nodes = [...new Set(failed.map((node) => nodeName(node, run)))];
  const text = failed.find((node) => node.error)?.error ?? run.error ?? null;
  const reason = text ? (text.split('\n').find((line) => line.trim())?.trim() ?? null) : null;
  return { nodes, reason };
}

/** What the retry-all pass reports: "3 retried", or "2 retried, 1 could not be: …". */
export function retrySummary(results: { ok: boolean; name: string; error?: string }[]): string {
  const done = results.filter((each) => each.ok).length;
  const failed = results.filter((each) => !each.ok);
  if (failed.length === 0) return `${done} retried.`;
  return `${done} retried, ${failed.length} could not be: ${failed.map((each) => `${each.name} (${each.error ?? 'unknown'})`).join('; ')}`;
}
