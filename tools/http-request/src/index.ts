import { z } from 'zod';
import {
  credential,
  defineTool,
  ToolPermanentError,
  ToolTransientError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import {
  HttpBlockedError,
  HttpResponseTooLargeError,
  HttpTooManyRedirectsError,
} from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  artifactKindFor,
  contentTypeOf,
  filenameFor,
  isPreviewable,
  shapeOf,
} from './response.js';

/**
 * Call any HTTP API.
 *
 * The most reusable node on the platform, and therefore the one whose limits
 * matter most: every request goes through `ctx.http`, which enforces the SSRF
 * policy at connect time, caps the response, bounds redirects and applies a
 * timeout. A URL from a webhook payload cannot become a proxy into the LAN
 * (docs/http-safety.md).
 *
 * A binary response is streamed into object storage and returned as a file
 * reference, so a 200 MB download never passes through the worker's heap.
 */

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

const inputSchema = z.object({
  url: ui(z.string().min(1).max(2048).describe('The full URL to request'), {
    control: 'url',
    placeholder: 'https://api.example.com/v1/things',
  }),

  method: ui(z.enum(METHODS).default('GET').describe('HTTP method'), { control: 'select' }),

  headers: ui(
    z
      .record(z.string(), z.string())
      .default({})
      .describe('Extra request headers, as a JSON object'),
    { control: 'json', placeholder: '{ "accept": "application/json" }' },
  ),

  query: ui(
    z.record(z.string(), z.string()).default({}).describe('Query parameters appended to the URL'),
    { control: 'json' },
  ),

  bodyType: ui(
    z
      .enum(['none', 'json', 'text', 'form'])
      .default('none')
      .describe('How to encode the request body'),
    { control: 'select' },
  ),

  body: ui(
    z.string().max(1_000_000).default('').describe('The request body, before encoding'),
    { control: 'code', language: 'json' },
  ),

  auth: ui(
    z
      .enum(['none', 'bearer', 'basic'])
      .default('none')
      .describe('Where the Authorization header comes from'),
    { control: 'select' },
  ),

  // Two credential fields rather than one polymorphic field: the selector has
  // to filter by type, and a bearer token and a username/password pair are
  // different contracts.
  bearerCredential: credential('http-bearer', { label: 'Bearer token', optional: true }),
  basicCredential: credential('http-basic', { label: 'Basic auth', optional: true }),

  responseType: ui(
    z
      .enum(['auto', 'json', 'text', 'binary'])
      .default('auto')
      .describe('Force how the response is read. Auto follows the Content-Type.'),
    { control: 'select' },
  ),

  timeoutMs: ui(
    z.number().int().min(1000).max(300_000).default(30_000).describe('Whole-request budget'),
    { control: 'duration', unit: 's' },
  ),

  maxRedirects: z.number().int().min(0).max(10).default(5).describe('Redirects to follow'),

  maxResponseBytes: z
    .number()
    .int()
    .min(1024)
    .max(1024 * 1024 * 1024)
    .default(64 * 1024 * 1024)
    .describe('Refuse a response larger than this'),

  failOnError: z
    .boolean()
    .default(false)
    .describe('Fail the node on a 4xx or 5xx instead of returning the status'),
});

const outputSchema = z.object({
  status: z.number(),
  ok: z.boolean(),
  headers: z.record(z.string(), z.string()),
  /** The URL that answered, after redirects. */
  url: z.string(),
  contentType: z.string(),
  /** Parsed JSON, when the response was JSON. */
  json: z.unknown().optional(),
  /** The body as text, when it was textual. */
  text: z.string().optional(),
  /** A reference to the stored file, when the response was binary. */
  file: z
    .object({
      type: z.literal('file'),
      artifactId: z.string(),
      filename: z.string(),
      mimeType: z.string(),
      size: z.number(),
      previewable: z.boolean(),
    })
    .optional(),
});

export const httpRequestTool = defineTool({
  id: 'http.request',
  name: 'HTTP Request',
  version: '1.0.0',
  description: 'Call any HTTP API. Binary responses are stored and returned as a file.',
  category: 'network',
  inputSchema,
  outputSchema,

  // No reservation: this is a network wait, not a claim on the machine. Making
  // it queue behind a resource budget it does not need would be a bottleneck.
  timeoutMs: 320_000,
  retry: { attempts: 3, backoffMs: 1500 },
  // A GET is safe to repeat; a POST may not be. The node cannot know which,
  // so it declares the cautious answer and the worker never auto-retries once
  // execute has begun.
  idempotent: false,
  node: { icon: 'Globe' },

  async healthCheck() {
    // Nothing to reach: the node's health is the network's, which is not this
    // tool's to report. Saying HEALTHY here is honest — the tool itself is fine.
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const url = withQuery(input.url, input.query);
    const headers = await buildHeaders(input, ctx);
    const body = encodeBody(input, headers);

    ctx.logger.info('Requesting', { method: input.method, url });

    let response;
    try {
      response = await ctx.http.request(url, {
        method: input.method,
        headers,
        body,
        timeoutMs: input.timeoutMs,
        maxRedirects: input.maxRedirects,
        maxResponseBytes: input.maxResponseBytes,
        signal: ctx.signal,
        // Always a stream, whatever the caller asked for.
        //
        // The shape is only knowable from the response's own Content-Type, so
        // buffering first and deciding afterwards would mean a 200 MB download
        // sat in the worker's heap before anyone realised it should have gone
        // straight to storage. Reading the stream into a buffer *after* the
        // type says "text" costs nothing — text responses are small and capped
        // — while a binary one is handed to storage untouched.
        stream: true,
      });
    } catch (cause) {
      throw asToolError(cause, url);
    }

    const contentType = contentTypeOf(response.headers);
    const shape = input.responseType === 'auto' ? shapeOf(contentType) : input.responseType;

    if (input.failOnError && response.status >= 400) {
      // Consume nothing further; the status is the whole answer.
      response.stream?.destroy();
      throw new ToolPermanentError(
        `${input.method} ${url} answered ${response.status} ${response.statusText}`,
        undefined,
        {
          remediation:
            response.status === 401 || response.status === 403
              ? 'Check the credential selected on this node.'
              : 'Check the URL and the request body.',
        },
      );
    }

    const metadata = {
      status: response.status,
      statusText: response.statusText,
      contentType,
      finalUrl: response.url,
      redirects: response.redirects,
      requestMethod: input.method,
    };
    const metrics = {
      durationMs: response.durationMs,
      redirectCount: response.redirects.length,
    };

    const common = {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      headers: response.headers,
      url: response.url,
      contentType,
    };

    if (shape === 'binary') {
      const filename = filenameFor(response.url, response.headers, contentType);
      const mimeType = contentType || 'application/octet-stream';

      // Straight from the socket to the bucket. Nothing accumulates here, which
      // is what lets a response be larger than the worker's heap.
      const stored = await ctx.saveArtifact(
        response.stream ?? response.body ?? Buffer.alloc(0),
        {
          filename,
          kind: artifactKindFor(mimeType),
          mimeType,
          maxBytes: input.maxResponseBytes,
          metadata: { sourceUrl: response.url, status: response.status },
        },
      );

      ctx.logger.info('Stored binary response', {
        artifactId: stored.id,
        bytes: stored.bytes,
        mimeType,
      });

      return toolResult(
        {
          ...common,
          file: {
            type: 'file' as const,
            artifactId: stored.id,
            filename: stored.filename,
            mimeType: stored.mimeType,
            size: stored.bytes,
            previewable: isPreviewable(mimeType, stored.filename),
          },
        },
        { metadata, metrics: { ...metrics, responseBytes: stored.bytes } },
      );
    }

    // Textual, so it is safe to collect — and it has already been bounded by
    // the client's own response cap.
    const text = response.stream
      ? (await collect(response.stream, input.maxResponseBytes)).toString('utf8')
      : (response.body ?? Buffer.alloc(0)).toString('utf8');

    const textMetrics = { ...metrics, responseBytes: Buffer.byteLength(text) };

    if (shape === 'json') {
      try {
        return toolResult(
          { ...common, json: JSON.parse(text) as unknown, text },
          { metadata, metrics: textMetrics },
        );
      } catch {
        // A body that claims JSON and is not is the server's fault, not a
        // transient one — say what it actually sent rather than "parse error".
        throw new ToolPermanentError(
          `${url} declared ${contentType} but the body is not valid JSON`,
          undefined,
          {
            remediation: `The first 200 characters were: ${text.slice(0, 200)}`,
          },
        );
      }
    }

    return toolResult({ ...common, text }, { metadata, metrics: textMetrics });
  },
});

/**
 * Reads a stream into memory, refusing to exceed the cap.
 *
 * Only ever called for a response the Content-Type says is textual. The cap is
 * belt and braces: the client already enforced one, and a server that lies
 * about its type should still not be able to exhaust the worker.
 */
async function collect(stream: NodeJS.ReadableStream, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > maxBytes) {
      throw new ToolPermanentError(
        `The response exceeded the ${maxBytes} byte limit and was not read`,
        undefined,
        { remediation: 'Raise "Max response bytes" on this node, or request a smaller resource.' },
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Merges extra query parameters into the URL without losing existing ones. */
function withQuery(raw: string, query: Record<string, string>): string {
  if (Object.keys(query).length === 0) return raw;
  try {
    const url = new URL(raw);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url.toString();
  } catch {
    // Not parseable. The client will reject it with a better message than
    // anything this function could invent.
    return raw;
  }
}

async function buildHeaders(
  input: z.infer<typeof inputSchema>,
  ctx: ToolContext,
): Promise<Record<string, string>> {
  // Lowercased so a caller-supplied `Content-Type` and a generated one cannot
  // both be sent.
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.headers)) {
    headers[key.toLowerCase()] = value;
  }

  if (input.auth === 'bearer') {
    if (!input.bearerCredential) {
      throw new ToolPermanentError('Bearer auth is selected but no credential is chosen', undefined, {
        remediation: 'Pick a bearer-token credential on this node, or set Auth to none.',
      });
    }
    const { token } = await ctx.credentials.get(input.bearerCredential, 'http-bearer');
    headers['authorization'] = `Bearer ${token}`;
  }

  if (input.auth === 'basic') {
    if (!input.basicCredential) {
      throw new ToolPermanentError('Basic auth is selected but no credential is chosen', undefined, {
        remediation: 'Pick a basic-auth credential on this node, or set Auth to none.',
      });
    }
    const { username, password } = await ctx.credentials.get(input.basicCredential, 'http-basic');
    headers['authorization'] = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }

  return headers;
}

function encodeBody(
  input: z.infer<typeof inputSchema>,
  headers: Record<string, string>,
): string | undefined {
  if (input.bodyType === 'none' || input.body === '') return undefined;

  if (input.bodyType === 'json') {
    headers['content-type'] ??= 'application/json';
    return input.body;
  }
  if (input.bodyType === 'form') {
    headers['content-type'] ??= 'application/x-www-form-urlencoded';
    return input.body;
  }
  headers['content-type'] ??= 'text/plain; charset=utf-8';
  return input.body;
}

/**
 * Turns a client failure into the right kind of tool failure.
 *
 * The distinction matters: a blocked URL or an oversized response will fail
 * identically on a retry, while a connection reset usually will not.
 */
/**
 * Advice that matches the refusal.
 *
 * A single generic message would send someone who wrote `file://` off to
 * configure a host allowlist that has nothing to do with their problem.
 */
function remediationForBlock(reason: string): string {
  if (reason.includes('scheme')) {
    return 'Only http:// and https:// URLs can be requested.';
  }
  if (reason.includes('credentials in the URL')) {
    return 'Move the username and password out of the URL and use the Auth setting on this node.';
  }
  if (reason === 'unreplayable-redirect') {
    return 'Set Max redirects to 0 and request the final URL directly.';
  }
  if (reason.includes('not a valid URL') || reason.includes('no host')) {
    return 'Check the URL.';
  }
  return 'This lab refuses requests to private and loopback addresses. Set HTTP_ALLOWED_HOSTS if this host is meant to be reachable.';
}

function asToolError(cause: unknown, url: string): Error {
  if (cause instanceof HttpBlockedError) {
    return new ToolPermanentError(cause.message, cause, {
      remediation: remediationForBlock(cause.reason),
    });
  }
  if (cause instanceof HttpResponseTooLargeError) {
    return new ToolPermanentError(cause.message, cause, {
      remediation: 'Raise "Max response bytes" on this node, or request a smaller resource.',
    });
  }
  if (cause instanceof HttpTooManyRedirectsError) {
    return new ToolPermanentError(cause.message, cause, {
      remediation: 'Raise "Max redirects", or point the node at the final URL.',
    });
  }

  const error = cause as Error;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') {
    return new ToolTransientError(`${url} did not answer in time`, cause);
  }
  return new ToolTransientError(`${url} could not be reached: ${error.message}`, cause);
}

export default httpRequestTool;
