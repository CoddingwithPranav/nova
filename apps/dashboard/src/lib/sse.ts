/**
 * Reads server-sent events off a streaming response.
 *
 * Nest frames each event as `data: <json>\n\n`. The remainder is carried
 * between reads — a frame split across two chunks is ordinary, and dropping
 * the tail loses the words in it.
 *
 * Hand-rolled rather than `EventSource`, because every streaming route in this
 * dashboard is a POST with a body — which `EventSource` cannot send — and
 * because a Stop button needs an `AbortController`, which `fetch` has and
 * `EventSource` does not.
 *
 * Generic in the event type: an Antigravity turn and a Nova turn frame
 * identically and differ only in what the JSON says.
 */
export async function* readEvents<T>(response: Response): AsyncGenerator<T> {
  const reader = response.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = parseFrame<T>(frame);
        if (event) yield event;
        boundary = buffer.indexOf('\n\n');
      }
    }
    const tail = parseFrame<T>(buffer);
    if (tail) yield tail;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function parseFrame<T>(frame: string): T | null {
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
