import { expect, test } from 'vitest';
import { frameFinished, frameText, frameThought, frameToolCalls, readFrames } from './frames.js';
import type { GeminiPayload } from './types.js';

function frame(parts: Record<string, unknown>[], finishReason?: string): GeminiPayload {
  return {
    candidates: [{ content: { parts }, ...(finishReason ? { finishReason } : {}) }],
  } as unknown as GeminiPayload;
}

test('text parts are joined and thinking parts are left out of the answer', () => {
  const payload = frame([
    { text: 'the answer ' },
    { text: 'because I thought so', thought: true },
    { text: 'continues' },
  ]);

  expect(frameText(payload)).toBe('the answer continues');
  expect(frameThought(payload)).toBe('because I thought so');
});

test('a frame wrapped in the response envelope reads the same', () => {
  const inner = frame([{ text: 'wrapped' }]);
  const wrapped = { response: inner } as unknown as GeminiPayload;

  expect(frameText(wrapped)).toBe('wrapped');
});

test('a function call comes back in OpenAI shape', () => {
  const calls = frameToolCalls(
    frame([{ functionCall: { name: 'find_tools', args: { query: 'tts' }, id: 'call_7' } }]),
  );

  expect(calls).toHaveLength(1);
  expect(calls?.[0]).toMatchObject({
    id: 'call_7',
    type: 'function',
    function: { name: 'find_tools', arguments: '{"query":"tts"}' },
  });
});

/**
 * The bug this file was one test short of catching.
 *
 * `frameText` and `frameFinished` looked through the `response` envelope and
 * `frameToolCalls` did not, so a wrapped frame's `functionCall` parts were
 * invisible: Nova streamed prose and never called a tool. The envelope was
 * tested for text above and for nothing else.
 */
test('a function call inside the response envelope is still read', () => {
  const inner = frame([{ functionCall: { name: 'find_tools', args: { query: 'captions' }, id: 'call_9' } }]);
  const wrapped = { response: inner } as unknown as GeminiPayload;

  const calls = frameToolCalls(wrapped);
  expect(calls).toHaveLength(1);
  expect(calls?.[0]).toMatchObject({
    id: 'call_9',
    function: { name: 'find_tools', arguments: '{"query":"captions"}' },
  });
});

test('a wrapped frame carrying a finish reason is terminal', () => {
  const wrapped = { response: frame([{ text: 'end' }], 'STOP') } as unknown as GeminiPayload;
  expect(frameFinished(wrapped)).toBe(true);
});

test('a call with no id upstream still gets one', () => {
  const calls = frameToolCalls(frame([{ functionCall: { name: 'check', args: {} } }]));
  expect(calls?.[0]?.id).toBeTruthy();
});

test('a frame with no calls answers null rather than an empty list', () => {
  expect(frameToolCalls(frame([{ text: 'hello' }]))).toBeNull();
});

test('only a frame carrying a finish reason is terminal', () => {
  expect(frameFinished(frame([{ text: 'mid' }]))).toBe(false);
  expect(frameFinished(frame([{ text: 'end' }], 'STOP'))).toBe(true);
});

test('a frame split across two chunks is not lost', async () => {
  const body = 'data: {"candidates":[{"content":{"parts":[{"text":"split"}]}}]}\n\n';
  const chunks = [body.slice(0, 30), body.slice(30)];

  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
  );

  const texts: string[] = [];
  for await (const payload of readFrames(response)) texts.push(frameText(payload));

  expect(texts).toEqual(['split']);
});

test('a last frame with no trailing blank line is still read', async () => {
  const response = new Response('data: {"candidates":[{"content":{"parts":[{"text":"tail"}]}}]}');

  const texts: string[] = [];
  for await (const payload of readFrames(response)) texts.push(frameText(payload));

  expect(texts).toEqual(['tail']);
});

test('a body-less response yields nothing rather than throwing', async () => {
  const response = new Response(null, { status: 204 });
  const seen: unknown[] = [];
  for await (const payload of readFrames(response)) seen.push(payload);
  expect(seen).toEqual([]);
});
