import type { AntigravityToolCall } from '@homelab/shared';
import { readEvents } from '@/lib/sse';

/**
 * What one turn sends back, frame by frame.
 *
 * Mirrors `StreamEvent` in the API. The framing itself lives in
 * `lib/sse.ts` — Nova's turns arrive the same way and differ only in what the
 * JSON says.
 */
export type TurnEvent =
  | { type: 'start'; model: string; accountId: string }
  | { type: 'delta'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'tool_calls'; toolCalls: AntigravityToolCall[] }
  | { type: 'error'; message: string; code: string | null }
  | { type: 'done'; status: 'complete' | 'stopped' };

export function readTurn(response: Response): AsyncGenerator<TurnEvent> {
  return readEvents<TurnEvent>(response);
}
