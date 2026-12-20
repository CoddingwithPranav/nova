/**
 * Server-sent events off a streaming response — the dashboard's `lib/sse.ts`,
 * split so the framing is a pure function the tests can feed chunk by chunk.
 *
 * Nest frames each event as `data: <json>\n\n`. A frame split across two
 * network chunks is ordinary, so the remainder is carried between reads;
 * dropping the tail loses the words in it.
 */

export interface SseBuffer {
  /** Everything received that has not yet made a whole frame. */
  rest: string;
}

/** Appends a chunk and returns every whole event it completed. */
export function takeEvents<T>(buffer: SseBuffer, chunk: string): T[] {
  buffer.rest += chunk.replace(/\r\n/g, '\n');
  const events: T[] = [];
  let boundary = buffer.rest.indexOf('\n\n');
  while (boundary !== -1) {
    const frame = buffer.rest.slice(0, boundary);
    buffer.rest = buffer.rest.slice(boundary + 2);
    const event = parseFrame<T>(frame);
    if (event) events.push(event);
    boundary = buffer.rest.indexOf('\n\n');
  }
  return events;
}

/** Whatever is left when the stream closes — a last frame with no blank line after it. */
export function flushEvents<T>(buffer: SseBuffer): T[] {
  const event = parseFrame<T>(buffer.rest);
  buffer.rest = '';
  return event ? [event] : [];
}

export function parseFrame<T>(frame: string): T | null {
  const data = frame
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .join('\n');
  if (!data) return null;
  try {
    return JSON.parse(data) as T;
  } catch {
    return null;
  }
}

/** The minimum of a streaming `Response` this reader needs — `expo/fetch` provides it. */
export interface StreamingResponse {
  body: ReadableStream<Uint8Array> | null;
}

export async function* readEvents<T>(response: StreamingResponse): AsyncGenerator<T> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  const buffer: SseBuffer = { rest: '' };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const event of takeEvents<T>(buffer, decoder.decode(value, { stream: true }))) yield event;
    }
    for (const event of flushEvents<T>(buffer)) yield event;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
