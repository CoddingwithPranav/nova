import { framesToCompletion, parseSseFrames, unwrapFrame } from './codec.js';
import type { GeminiPayload, OpenAIToolCall } from './types.js';

/**
 * Reading a streamed generation, frame by frame.
 *
 * These lived privately inside the API's chat service until Nova needed the
 * same four questions answered — what text arrived, what the model was
 * thinking, what it asked to call, and whether it finished. They belong here,
 * beside the codec that parses the frames, because "how do you read a Gemini
 * frame" is the transport's business and two copies of it would drift the
 * first time Google changes a part shape.
 */

/**
 * The SSE body, frame by frame.
 *
 * Hand-rolled rather than buffered, because buffering is the one thing this
 * path cannot do: the whole point is the tokens arriving. The remainder is
 * carried between reads — a frame is split across chunks often enough that
 * dropping the tail loses words.
 */
export async function* readFrames(response: Response): AsyncGenerator<GeminiPayload> {
  const reader = response.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseFrames(buffer);
      buffer = parsed.remainder;
      for (const frame of parsed.frames) yield frame as GeminiPayload;
    }
    // Whatever is left after the socket closes. `parseSseFrames` only emits
    // frames that were terminated by a blank line, so the remainder has to be
    // given one before it will be read at all — and the attempt is guarded,
    // because a stream cut off mid-frame leaves invalid JSON and `JSON.parse`
    // throwing here would turn a lost last frame into a lost whole turn.
    if (buffer.trim().length > 0) {
      try {
        const tail = parseSseFrames(`${buffer}\n\n`);
        for (const frame of tail.frames) yield frame as GeminiPayload;
      } catch {
        // Truncated mid-frame. There is nothing in it to recover.
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** The answer. A thinking part is deliberately not part of it. */
export function frameText(frame: GeminiPayload): string {
  return partsOf(frame)
    .filter((part) => !part.thought && part.text)
    .map((part) => part.text)
    .join('');
}

/** The reasoning, which is shown but never replayed back to the model. */
export function frameThought(frame: GeminiPayload): string {
  return partsOf(frame)
    .filter((part) => part.thought && part.text)
    .map((part) => part.text)
    .join('');
}

/**
 * What the model asked to call, in OpenAI shape.
 *
 * Goes through `framesToCompletion` on a single frame rather than reading
 * `functionCall` parts directly, so that a call arriving without an id gets
 * the same synthesised one the non-streaming path would give it.
 */
export function frameToolCalls(frame: GeminiPayload): OpenAIToolCall[] | null {
  const completion = framesToCompletion([frame], 'stream', 'stream', 0) as unknown as {
    choices?: { message?: { tool_calls?: OpenAIToolCall[] } }[];
  };
  const calls = completion.choices?.[0]?.message?.tool_calls;
  return calls && calls.length > 0 ? calls : null;
}

/** Whether this frame ended the generation. */
export function frameFinished(frame: GeminiPayload): boolean {
  return (unwrapFrame(frame).candidates ?? []).some((candidate) => Boolean(candidate.finishReason));
}

function partsOf(frame: GeminiPayload) {
  return (unwrapFrame(frame).candidates ?? []).flatMap((candidate) => candidate.content?.parts ?? []);
}
