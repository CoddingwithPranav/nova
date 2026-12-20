import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';
import {
  HttpBlockedError,
  HttpNetworkError,
  HttpResponseTooLargeError,
  HttpTooManyRedirectsError,
  type HttpClient,
  type HttpRedirectHop,
  type HttpRequestOptions,
  type HttpResponse,
} from '@homelab/tool-sdk';
import { blockedReason, checkUrl, DEFAULT_POLICY, isAllowedHost, type SsrfPolicy } from './ssrf.js';

/**
 * The one outbound HTTP client the platform uses.
 *
 * Tools reach it through `ctx.http`, never by importing it, so a tool cannot
 * opt out of any of this by accident (docs/http-safety.md).
 */

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_REDIRECTS = 5;
/** 64 MB. Anything larger should be streamed to storage, not held in memory. */
export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export interface GuardedHttpClientOptions {
  policy?: SsrfPolicy;
  timeoutMs?: number;
  maxRedirects?: number;
  maxResponseBytes?: number;
  /** Injected by tests. Production always uses the guarded dispatcher. */
  dispatcher?: Dispatcher;
}

/**
 * Which of a name's approved addresses to connect to: the first IPv4 one,
 * when there is one. A name answering v6 first on a host with no v6 route
 * connects to nothing and times out, and every cloud VM this lab has run on
 * was such a host (the Oracle VM has no default v6 route at all). Node's own
 * order is "verbatim" — whatever the resolver said — so it cannot be relied
 * on, and the guard has already looked at every address anyway.
 */
export function preferIPv4<T extends { address: string; family: number }>(resolved: readonly T[]): T {
  return resolved.find((entry) => entry.family === 4) ?? resolved[0]!;
}

/**
 * An agent whose DNS lookup refuses a blocked address.
 *
 * This is the load-bearing part, and the reason the check is not simply "look
 * up the hostname, then fetch it". Between a pre-flight resolution and the
 * actual connection, DNS can change its answer — a name that resolved to a
 * public address when checked can resolve to `169.254.169.254` a millisecond
 * later, when connected. That is DNS rebinding, and a pre-flight check does
 * not stop it.
 *
 * Validating inside the connect-time lookup closes the window entirely: the
 * addresses this function approves are the addresses the socket is opened to,
 * with no gap between the two. It also covers every redirect hop for free,
 * because each hop opens its own connection.
 */
export function guardedAgent(policy: SsrfPolicy): Dispatcher {
  return new Agent({
    // The caller's `timeoutMs` is the one clock: an AbortSignal bounds the
    // whole exchange, redirects and body included. undici's own header and
    // body timers (300 s each by default) cut a request short whatever the
    // caller allowed - a Gemini track that took six minutes behind the
    // gateway's buffering proxy failed "did not answer" at exactly five, on
    // every account, while the node had asked for sixteen (nova, 2026-10-19).
    headersTimeout: 0,
    bodyTimeout: 0,
    connect: {
      lookup(hostname, options, callback) {
        if (policy.allowPrivateNetworks || isAllowedHost(hostname, policy.allowedHosts)) {
          dnsLookup(hostname, options, callback);
          return;
        }

        // `all: true` so every address a name resolves to is inspected. A
        // name answering with one public and one private address is the
        // shape of a deliberate bypass, and checking only the first would
        // fall for it.
        dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
          if (error) {
            callback(error, '', 0);
            return;
          }

          const resolved = Array.isArray(addresses) ? addresses : [addresses];
          for (const entry of resolved) {
            const reason = blockedReason(entry.address);
            if (reason) {
              callback(
                new HttpBlockedError(
                  `${hostname} resolves to ${entry.address}, which is ${reason}`,
                  reason,
                ),
                '',
                0,
              );
              return;
            }
          }

          // Node's callback is overloaded on whether `all` was requested.
          // The caller asked for whichever it asked for; give it that.
          if (options.all) {
            callback(null, resolved);
            return;
          }
          const first = preferIPv4(resolved);
          callback(null, first.address, first.family);
        });
      },
    },
  });
}


/**
 * URL-level policy, applied before any connection.
 *
 * This also has to catch a **literal IP address in the URL**, which is the
 * one case the connect-time guard cannot see: `http://169.254.169.254/` never
 * goes through DNS, so the agent's `lookup` is never called and the socket
 * opens straight to the metadata endpoint. Relying on the lookup alone left
 * exactly the target the guard exists for wide open.
 *
 * So: literal addresses are checked here, names are checked at connect time,
 * and between them every request is covered.
 */
export function assertUrlAllowed(policy: SsrfPolicy, raw: string): URL {
  const checked = checkUrl(raw);
  if ('reason' in checked) {
    throw new HttpBlockedError(`Refused to request ${raw}: ${checked.reason}`, checked.reason);
  }

  const { url } = checked;
  if (policy.allowPrivateNetworks || isAllowedHost(url.hostname, policy.allowedHosts)) {
    return url;
  }

  // URL brackets an IPv6 literal; `isIP` wants it bare.
  const literal = url.hostname.startsWith('[')
    ? url.hostname.slice(1, -1)
    : url.hostname;

  if (isIP(literal)) {
    const reason = blockedReason(literal);
    if (reason) {
      throw new HttpBlockedError(
        `Refused to request ${url.hostname}: the address is ${reason}`,
        reason,
      );
    }
  }

  return url;
}

export class GuardedHttpClient implements HttpClient {
  private readonly policy: SsrfPolicy;
  private readonly defaults: Required<
    Pick<HttpRequestOptions, 'timeoutMs' | 'maxRedirects' | 'maxResponseBytes'>
  >;
  private readonly dispatcher: Dispatcher;

  constructor(options: GuardedHttpClientOptions = {}) {
    this.policy = options.policy ?? DEFAULT_POLICY;
    this.defaults = {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
      maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    };
    this.dispatcher = options.dispatcher ?? guardedAgent(this.policy);
  }

  async request(rawUrl: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? this.defaults.timeoutMs;
    const maxRedirects = options.maxRedirects ?? this.defaults.maxRedirects;
    const maxResponseBytes = options.maxResponseBytes ?? this.defaults.maxResponseBytes;

    // One budget for the whole exchange, redirects included — otherwise a chain
    // of slow redirects multiplies the timeout by the redirect limit.
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([deadline, options.signal])
      : deadline;

    const redirects: HttpRedirectHop[] = [];
    let current = assertUrlAllowed(this.policy, rawUrl);
    let method = (options.method ?? 'GET').toUpperCase();
    let body = options.body;

    for (let hop = 0; ; hop += 1) {
      let response;
      try {
        response = await undiciFetch(current.toString(), {
          method,
          headers: options.headers ?? {},
          ...(body === undefined ? {} : { body: toBodyInit(body), duplex: 'half' }),
          // Followed by hand, not by the runtime: the count has to be capped, and
          // every hop's URL re-checked against the scheme and credential rules
          // before it is fetched.
          redirect: 'manual',
          signal,
          dispatcher: this.dispatcher,
        });
      } catch (cause) {
        throw networkFailure(cause, current, options.signal ?? null, timeoutMs);
      }

      if (isRedirect(response.status)) {
        const location = response.headers.get('location');
        if (!location) break;

        // Zero means "do not follow", so the 3xx *is* the answer and the tool
        // can read Location and decide. A positive limit that is exhausted is
        // a different thing: following was asked for and could not finish,
        // which is a failure rather than a result.
        if (maxRedirects === 0) {
          const headers: Record<string, string> = {};
          response.headers.forEach((value, key) => {
            headers[key] = value;
          });
          const body = options.stream
            ? undefined
            : await readCapped(response, maxResponseBytes);
          if (options.stream) void response.body?.cancel();
          return {
            status: response.status,
            statusText: response.statusText,
            headers,
            url: current.toString(),
            redirects,
            durationMs: Date.now() - started,
            ...(body ? { body } : {}),
          };
        }

        if (hop >= maxRedirects) {
          void response.body?.cancel();
          throw new HttpTooManyRedirectsError(maxRedirects);
        }

        const next = assertUrlAllowed(this.policy, new URL(location, current).toString());
        redirects.push({ url: current.toString(), status: response.status });

        // 303 always becomes GET; 301/302 do in practice because every browser
        // does it and servers depend on that. 307/308 preserve the method,
        // which is the whole reason they exist.
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== 'HEAD')) {
          method = 'GET';
          body = undefined;
        }

        // A stream body cannot be replayed on a second request. Failing with a
        // clear message beats silently sending an empty body.
        if (body !== undefined && isStream(body)) {
          void response.body?.cancel();
          throw new HttpBlockedError(
            'The server redirected a streamed request body, which cannot be replayed. Send a buffer, or set maxRedirects to 0.',
            'unreplayable-redirect',
          );
        }

        void response.body?.cancel();
        current = next;
        continue;
      }

      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });

      const base = {
        status: response.status,
        statusText: response.statusText,
        headers,
        url: current.toString(),
        redirects,
        durationMs: Date.now() - started,
      };

      if (options.stream) {
        // The bytes go from the socket to wherever the caller sends them —
        // usually straight into object storage — without being collected here.
        const stream = response.body
          ? Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
          : Readable.from([]);
        return { ...base, stream };
      }

      return { ...base, body: await readCapped(response, maxResponseBytes) };
    }

    throw new HttpBlockedError('The server sent a redirect with no Location header', 'bad-redirect');
  }

}

/**
 * Reads a body, refusing to exceed the cap.
 *
 * Counted while reading rather than trusted from `Content-Length`: a chunked
 * response declares no length, and a header is a claim rather than a fact.
 */
async function readCapped(
  response: Awaited<ReturnType<typeof undiciFetch>>,
  maxBytes: number,
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);

  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    // A cheap early exit when the server is honest. Never the only check.
    void response.body.cancel();
    throw new HttpResponseTooLargeError(maxBytes);
  }

  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body.getReader();

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpResponseTooLargeError(maxBytes);
    }
    chunks.push(Buffer.from(value));
  }

  return Buffer.concat(chunks);
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function isStream(body: unknown): body is Readable {
  return body instanceof Readable;
}

/**
 * undici's body accepts a string, a typed array or a web stream. `BodyInit`
 * comes from the DOM lib, which this package does not load, so the shape is
 * named through undici's own request options instead.
 */
type UndiciBody = NonNullable<Parameters<typeof undiciFetch>[1]>['body'];

function toBodyInit(body: string | Buffer | Readable): UndiciBody {
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return new Uint8Array(body);
  return Readable.toWeb(body) as unknown as UndiciBody;
}

/** Reads the SSRF policy from the environment. */
export function loadSsrfPolicy(env: NodeJS.ProcessEnv = process.env): SsrfPolicy {
  return {
    allowPrivateNetworks: env['HTTP_ALLOW_PRIVATE_NETWORKS'] === 'true',
    allowedHosts: (env['HTTP_ALLOWED_HOSTS'] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  };
}

// Connect-phase failures: nothing of the request reached the server, so a
// retry cannot repeat a side effect however the tool is declared. Anything
// else - a reset mid-exchange, a socket closed while the body was read - may
// have been delivered, and stays bound by the tool's own idempotence.
const NEVER_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * The errno on a transport failure, looking inside an `AggregateError` too:
 * a host with both an A and an AAAA record fails as one of those, with the
 * per-address errors nested and nothing useful on the outside.
 */
function codeOf(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const own = (error as { code?: unknown }).code;
  if (typeof own === 'string') return own;
  const nested = (error as { errors?: unknown }).errors;
  if (Array.isArray(nested)) {
    for (const each of nested) {
      const found = codeOf(each);
      if (found) return found;
    }
  }
  return '';
}

/** Undici's transport failures, typed - see `HttpNetworkError`. */
function networkFailure(
  cause: unknown,
  url: URL,
  callerSignal: AbortSignal | null,
  timeoutMs: number,
): unknown {
  // The caller cancelled: that is a decision, not a transport failure, and it
  // must reach the worker as the cancellation it is.
  if (callerSignal?.aborted) return cause;
  if (cause instanceof HttpBlockedError) return cause;

  const inner = (cause as { cause?: unknown })?.cause;
  const code = codeOf(inner) || codeOf(cause);
  const timedOut = (cause as { name?: string })?.name === 'TimeoutError' || code === 'UND_ERR_HEADERS_TIMEOUT';
  if (timedOut) {
    // The budget ran out with the request already on the wire: it may have
    // been served. Retried only where the tool says a repeat is safe.
    return new HttpNetworkError(
      `${url.host} did not answer within ${timeoutMs} ms`,
      true,
      undefined,
      { cause },
    );
  }
  const detail = (inner as Error)?.message || (cause as Error)?.message || 'the connection failed';
  return new HttpNetworkError(
    `Could not reach ${url.host}: ${detail}`,
    !NEVER_SENT.has(code),
    // A host that is down or unresolvable is worth a pause; a reset is not
    // told apart here, and the scheduler's own backoff covers it.
    NEVER_SENT.has(code) ? 30_000 : undefined,
    { cause },
  );
}
