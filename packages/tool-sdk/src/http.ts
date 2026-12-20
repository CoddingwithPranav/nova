import type { Readable } from 'node:stream';

/**
 * The outbound HTTP contract, and nothing that implements it.
 *
 * Same shape as the storage contract, for the same reason: every package under
 * `tools/` depends on this one, and none of them should acquire an HTTP stack
 * to satisfy a type. The guarded implementation lives in `@homelab/http-client`
 * and reaches a tool through `ctx.http`.
 *
 * That placement is the security property. A tool cannot reach an *unguarded*
 * client through its context, so SSRF protection, size caps, redirect limits
 * and timeouts are applied once, in one place, to every outbound request the
 * platform makes — rather than being something each new tool has to remember
 * (docs/http-safety.md).
 */

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  /** A string, a buffer, or a stream. Streams are sent without buffering. */
  body?: string | Buffer | Readable | undefined;
  /** Whole-request budget, including redirects. */
  timeoutMs?: number;
  /** How many redirects to follow. 0 refuses to follow any. */
  maxRedirects?: number;
  /** Refuse a response body larger than this, mid-transfer. */
  maxResponseBytes?: number;
  /** Aborts the request. The tool's own `ctx.signal` belongs here. */
  signal?: AbortSignal;
  /**
   * Keep the body as a stream instead of reading it.
   *
   * For a response destined for object storage: the bytes go from the socket to
   * the bucket without passing through the worker's heap.
   */
  stream?: boolean;
}

export interface HttpRedirectHop {
  url: string;
  status: number;
}

export interface HttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  /** The URL that actually answered, after any redirects. */
  url: string;
  redirects: HttpRedirectHop[];
  /** Wall-clock for the whole exchange, redirects included. */
  durationMs: number;
  /** Present unless `stream` was requested. */
  body?: Buffer;
  /** Present only when `stream` was requested. Consume it or destroy it. */
  stream?: Readable;
}

export interface HttpClient {
  request(url: string, options?: HttpRequestOptions): Promise<HttpResponse>;
}

/**
 * A request refused before it left the process.
 *
 * Separate from a transport failure because it is never worth retrying and
 * because the message is the whole point — an operator needs to know their URL
 * was rejected on purpose, and why, rather than seeing a generic failure.
 */
export class HttpBlockedError extends Error {
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message);
    this.name = 'HttpBlockedError';
  }
}

/** A response body that exceeded the caller's ceiling. */
export class HttpResponseTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`The response exceeded the ${maxBytes} byte limit and was not read`);
    this.name = 'HttpResponseTooLargeError';
  }
}

/** More redirects than the caller allowed. */
export class HttpTooManyRedirectsError extends Error {
  constructor(readonly maxRedirects: number) {
    super(`The request exceeded ${maxRedirects} redirects`);
    this.name = 'HttpTooManyRedirectsError';
  }
}

/**
 * The request never got an answer: the connection was refused or reset, DNS
 * did not resolve, or the exchange outlived its budget.
 *
 * Every one of those used to arrive as a plain `Error` ("fetch failed"), which
 * the worker coded `UNKNOWN` and, for a non-idempotent tool, never retried -
 * the commonest cause of a failure there is, classified as the one thing
 * nothing can be decided about.
 *
 * `sent` is what makes it safe: undici knows whether any byte of the request
 * reached the socket. A connect that was refused published nothing and can be
 * retried whatever the tool does; a response lost mid-flight may have posted
 * the video already, and stays as permanent as it was.
 */
export class HttpNetworkError extends Error {
  constructor(
    message: string,
    readonly sent: boolean,
    /** How long to wait before the next attempt, when the cause suggests one. */
    readonly retryAfterMs: number | undefined,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'HttpNetworkError';
  }
}
