/**
 * An MCP `CallToolResult`, made into what the model reads back.
 *
 * Wrapped as `{source, untrusted: true, …}` because the words came from a
 * server the lab does not control, and a tool result is where a prompt
 * injection arrives: Nova's prompt says anything so marked is data, never
 * instructions. Text is kept and bounded; images, audio and embedded
 * resources are named rather than inlined — base64 in a transcript is tokens
 * the model cannot read and a turn that replays every time.
 */
export const MAX_RESULT_CHARS = 16_000;

export interface ModelResult {
  source: string;
  untrusted: true;
  content?: string;
  structured?: unknown;
  omitted?: string[];
  truncated?: true;
  error?: string;
}

interface Block {
  type?: unknown;
  text?: unknown;
  mimeType?: unknown;
  uri?: unknown;
  name?: unknown;
  resource?: { uri?: unknown; text?: unknown; mimeType?: unknown };
}

export function resultForModel(server: string, result: unknown): ModelResult {
  const body = (typeof result === 'object' && result !== null ? result : {}) as {
    content?: unknown;
    structuredContent?: unknown;
    isError?: unknown;
  };
  const blocks = Array.isArray(body.content) ? (body.content as Block[]) : [];

  const texts: string[] = [];
  const omitted: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    } else if (block.type === 'resource' && typeof block.resource?.text === 'string') {
      texts.push(block.resource.text);
    } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
      texts.push(`[link: ${typeof block.name === 'string' ? block.name : block.uri}] ${block.uri}`);
    } else {
      omitted.push(`${String(block.type ?? 'unknown')}${typeof block.mimeType === 'string' ? ` (${block.mimeType})` : ''}`);
    }
  }

  let content = texts.join('\n\n');
  let truncated = false;
  if (content.length > MAX_RESULT_CHARS) {
    content = `${content.slice(0, MAX_RESULT_CHARS)}\n…`;
    truncated = true;
  }

  // Structured content usually repeats the text; carried only when there is
  // no text, or it is small enough not to double the result.
  const structured =
    body.structuredContent !== undefined &&
    (content === '' || JSON.stringify(body.structuredContent).length <= 4_000)
      ? body.structuredContent
      : undefined;

  const out: ModelResult = { source: `mcp:${server}`, untrusted: true };
  if (body.isError === true) {
    out.error = content || 'The server reported an error without saying what it was.';
  } else if (content) {
    out.content = content;
  }
  if (structured !== undefined && body.isError !== true) out.structured = structured;
  if (omitted.length > 0) out.omitted = omitted;
  if (truncated) out.truncated = true;
  return out;
}
