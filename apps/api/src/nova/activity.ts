import type { NovaActivity, NovaMessageDto } from '@homelab/shared';

/**
 * A conversation's tool calls, from its stored messages, for the Activity panel.
 *
 * Pure: the three things that know what a call *means* — the toolbox's
 * summary, the one-line result, the job or run it started — are handed in, so
 * this is only the walk over the transcript and its timing.
 */
export function buildActivity(
  messages: readonly NovaMessageDto[],
  describe: {
    summarise(name: string, args: unknown): string;
    result(ok: boolean, result: unknown): string;
    ref(result: unknown): { ref?: { jobId?: string; runId?: string } };
  },
): NovaActivity[] {
  const results = new Map<string, NovaMessageDto>();
  for (const message of messages) {
    if (message.role === 'tool' && message.toolCallId) results.set(message.toolCallId, message);
  }

  const out: NovaActivity[] = [];
  let turn = -1;
  for (const message of messages) {
    if (message.role === 'user') {
      turn += 1;
      continue;
    }
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue;

    // The second call in one message starts when the first one ended.
    let startedAt = message.createdAt;
    for (const call of message.toolCalls) {
      const stored = results.get(call.id);
      const parsed = parse(stored?.content ?? null);
      const failed = Boolean(parsed && typeof parsed === 'object' && 'error' in parsed);
      const declined = Boolean(parsed && typeof parsed === 'object' && (parsed as { declined?: unknown }).declined);
      const ok = Boolean(stored) && !failed && !declined;
      const endedAt = stored?.createdAt ?? startedAt;
      out.push({
        callId: call.id,
        name: call.function.name,
        summary: describe.summarise(call.function.name, parse(call.function.arguments)),
        ok,
        declined,
        result: stored ? describe.result(ok, parsed) : 'Never finished.',
        startedAt,
        endedAt,
        turn: Math.max(0, turn),
        ...describe.ref(parsed),
      });
      startedAt = endedAt;
    }
  }
  return out;
}

function parse(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
