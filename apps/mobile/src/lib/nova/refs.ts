import type { NovaMessageDto } from '@homelab/shared';

import type { LiveCall } from './turn';

/**
 * The jobs and runs a conversation started, newest first — what the Activity
 * shelf shows the results of. A port of the dashboard's `startedRefs`
 * (use-turn-jobs.ts): the live turn's calls carry `ref` on the event, stored
 * ones carry it in the tool message's JSON.
 */
export interface StartedRef {
  key: string;
  jobId?: string;
  runId?: string;
}

const STARTERS = new Set(['run_tool', 'run_workflow', 'retry_run']);

export function refKey(ref: { jobId?: string; runId?: string } | undefined): string | null {
  return ref?.runId ? `run:${ref.runId}` : ref?.jobId ? `job:${ref.jobId}` : null;
}

export function startedRefs(messages: readonly NovaMessageDto[], calls: readonly LiveCall[]): StartedRef[] {
  const seen = new Set<string>();
  const out: StartedRef[] = [];
  const push = (ref: { jobId?: string; runId?: string }) => {
    const key = refKey(ref);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ key, ...ref });
  };

  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const ref = calls[index]?.ref;
    if (ref) push(ref);
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'tool' || !message.name || !STARTERS.has(message.name) || !message.content) {
      continue;
    }
    try {
      const parsed = JSON.parse(message.content) as { jobId?: unknown; runId?: unknown };
      push({
        ...(typeof parsed.jobId === 'string' ? { jobId: parsed.jobId } : {}),
        ...(typeof parsed.runId === 'string' ? { runId: parsed.runId } : {}),
      });
    } catch {
      // A refusal is prose, not JSON. Nothing started.
    }
  }
  return out;
}
