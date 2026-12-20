import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type FetchLike,
  type OAuthClientProvider,
} from '@modelcontextprotocol/client';
import type { McpCachedTool } from '@homelab/shared';

export type TransportKind = 'streamable-http' | 'sse';

export interface ConnectOptions {
  /** The guarded fetch. Never the global — that would step around the SSRF guard. */
  fetch: FetchLike;
  authProvider?: OAuthClientProvider;
  headers?: Record<string, string>;
  /** Tried first when a previous connect settled on it. */
  prefer?: TransportKind;
  onToolsChanged?: () => void;
}

export interface Connected {
  client: Client;
  transport: TransportKind;
}

const CLIENT_INFO = { name: 'homelab-nova', version: '1.0.0' };

/**
 * Connects over Streamable HTTP, falling back to the legacy SSE transport on
 * a fresh client — the SDK's own recipe. An authorization challenge is not a
 * reason to fall back: it is the answer, and it is rethrown for the caller to
 * start OAuth with.
 */
export async function connect(url: string, options: ConnectOptions): Promise<Connected> {
  const order: TransportKind[] = options.prefer === 'sse' ? ['sse', 'streamable-http'] : ['streamable-http', 'sse'];
  let first: unknown = null;

  for (const kind of order) {
    const client = new Client(CLIENT_INFO, {
      capabilities: {},
      ...(options.onToolsChanged
        ? { listChanged: { tools: { onChanged: () => options.onToolsChanged?.() } } }
        : {}),
    });
    const common = {
      fetch: options.fetch,
      ...(options.authProvider ? { authProvider: options.authProvider } : {}),
      ...(options.headers ? { requestInit: { headers: options.headers } } : {}),
    };
    const transport =
      kind === 'streamable-http'
        ? new StreamableHTTPClientTransport(new URL(url), common)
        : new SSEClientTransport(new URL(url), common);
    try {
      await client.connect(transport);
      return { client, transport: kind };
    } catch (error) {
      await client.close().catch(() => undefined);
      if (isUnauthorized(error)) throw error;
      first ??= error;
      // The spec's legacy detection: a POST answered 400, 404 or 405 is an
      // old SSE-only server. Anything else is the server's real answer, and
      // trying SSE anyway is worse than useless — its transport raises a
      // failed stream from inside an event handler, outside every await.
      if (kind === 'streamable-http' && !isLegacyAnswer(error)) break;
    }
  }
  throw first;
}

/** Every tool, following the cursor. Bounded: a server that pages forever is a bug. */
export async function listAllTools(client: Client): Promise<McpCachedTool[]> {
  const tools: McpCachedTool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await client.listTools(cursor ? { cursor } : undefined);
    for (const tool of result.tools) {
      tools.push({
        name: tool.name,
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: (tool.inputSchema ?? { type: 'object' }) as Record<string, unknown>,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      });
    }
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return tools;
}

/**
 * The SDK's own class, or a 401 in its other shape: with no auth provider the
 * Streamable HTTP transport reports one as an `SdkHttpError` whose
 * `data.status` is 401 (captured against mcp.linear.app, 2026-09-26).
 */
export function isUnauthorized(error: unknown): boolean {
  if (error instanceof UnauthorizedError) return true;
  return httpStatusOf(error) === 401;
}

export function httpStatusOf(error: unknown): number | null {
  const shaped = error as { data?: { status?: unknown }; code?: unknown } | null;
  if (typeof shaped?.data?.status === 'number') return shaped.data.status;
  if (typeof shaped?.code === 'number') return shaped.code;
  return null;
}

function isLegacyAnswer(error: unknown): boolean {
  const status = httpStatusOf(error);
  return status === 400 || status === 404 || status === 405;
}
