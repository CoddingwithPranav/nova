import { describe, expect, it } from 'vitest';
import { toAgentFrames } from './nova.service.js';

/**
 * Upstream sends the finish frame and then keeps the socket open. A reader
 * that waited for the close hung every local turn after the reply had
 * streamed (2026-09-26).
 */
describe('toAgentFrames', () => {
  it('ends at the finish frame even when the stream never closes', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const frame = (payload: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        frame({ candidates: [{ content: { role: 'model', parts: [{ text: 'Hello there.' }] } }] });
        frame({ candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }] });
        // …and nothing else, ever: no close.
      },
    });
    const response = new Response(body, { headers: { 'content-type': 'text/event-stream' } });

    const frames = [];
    const deadline = setTimeout(() => {
      throw new Error('toAgentFrames waited for a close that never comes');
    }, 2_000);
    for await (const frame of toAgentFrames(response)) frames.push(frame);
    clearTimeout(deadline);

    expect(frames).toEqual([{ type: 'text', text: 'Hello there.' }, { type: 'finish', reason: null }]);
  });
});
