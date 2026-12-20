import {
  FailureCode,
  HttpBlockedError,
  ToolPermanentError,
  ToolTransientError,
  type HttpClient,
  type Logger,
  type ToolContext,
} from '@homelab/tool-sdk';
import { classifyFailure, isMediaRoute, parseFailure, type GatewayFailure } from './errors.js';

/**
 * The seam to the gateway.
 *
 * The gateway is a separate server — its own repository, its own process,
 * usually its own machine. It owns every provider concern: the browser
 * sessions, the Playwright automation, the Chrome extension, the polling of
 * each provider's own UI. **None of that is reimplemented here, and none of it
 * should be.** What lives in this package is the request shaping, the status
 * classification and the poll loop for a contract the gateway documents in
 * `docs/integration.md` and its OpenAPI document.
 *
 * Everything goes through `ctx.http`, so the SSRF policy, the size cap, the
 * redirect limit and cancellation apply to a gateway call exactly as they do to
 * any other outbound request (docs/http-safety.md). A gateway on a private
 * address needs its host in `HTTP_ALLOWED_HOSTS`; that is deliberate.
 */

/**
 * The wrapper prefixes the gateway mounts, one per provider.
 *
 * A path segment, not a mount: the gateway proxies `/{service}/{path}` onto the
 * sub-application itself, which is why a wrapper's own routes read as
 * `/v1/...` here and are reached as `/{wrapper}/v1/...`.
 */
export type WrapperPrefix = 'gemini' | 'flow' | 'qwen' | 'chatgpt' | 'youtube' | 'facebook' | 'tiktok-ads';

export const WRAPPERS: readonly WrapperPrefix[] = [
  'gemini',
  'flow',
  'qwen',
  'chatgpt',
  'youtube',
  'facebook',
  'tiktok-ads',
];

export interface Gateway {
  baseUrl: string;
  /** Empty when the gateway runs with no `WRAPPER_API_KEY`, which it allows. */
  apiKey: string;
}

/**
 * How long each kind of call may take, from the guide's §A5.
 *
 * "Many HTTP libraries default to 30-60s, which is far too short." A chat
 * answer may take the provider's own five-minute request timeout; Gemini's is
 * fifteen; an image one to ten; a full-length music track several. The gateway
 * is the one that should give up and say why, so every budget here is a
 * little over the gateway's own.
 */
export const CALL_TIMEOUT_MS = 60_000;
export const POLL_TIMEOUT_MS = 30_000;
export const CHAT_TIMEOUT_MS = 330_000;
export const GEMINI_CHAT_TIMEOUT_MS = 930_000;
export const AI_MODE_TIMEOUT_MS = 200_000;
export const IMAGE_TIMEOUT_MS = 660_000;
export const MUSIC_TIMEOUT_MS = 950_000;
export const FILE_TIMEOUT_MS = 300_000;

/** A gateway error body is small; a model list or an options read is too. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export async function resolveGateway(
  ctx: ToolContext,
  credentialId: string | undefined,
): Promise<Gateway> {
  const chosen = credentialId ?? ctx.assignedCredentialId;
  if (!chosen) {
    throw new ToolPermanentError('No AI gateway was available for this run.', undefined, {
      remediation:
        'Open Settings → Gateway, add a gateway and give it at least one worker slot — or pick a gateway on this node.',
    });
  }

  // A node names a gateway; that gateway can be deleted in Settings while
  // every saved graph still pins its id, and the run then failed on attempt
  // one with "credential not found" - twice in nova's last fortnight. The
  // scheduler has already assigned a pool member regardless of the pin, so
  // the run falls back to it and says so, rather than dying over a name.
  const assigned = ctx.assignedCredentialId;
  let values: Readonly<Record<string, string>>;
  try {
    values = await ctx.credentials.get(chosen, 'api-wrapper');
  } catch (cause) {
    if (!assigned || assigned === chosen) throw cause;
    ctx.logger.warn(
      `The gateway this node names (${chosen}) could not be opened, so the run is using the ` +
        `gateway the scheduler assigned it (${assigned}). Repoint the node in Settings → Gateway.`,
    );
    values = await ctx.credentials.get(assigned, 'api-wrapper');
  }
  const baseUrl = (values['baseUrl'] ?? '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new ToolPermanentError('That gateway credential has no base URL.', undefined, {
      remediation: "Open Settings → Gateway and set the gateway's base URL.",
    });
  }

  return { baseUrl, apiKey: (values['apiKey'] ?? '').trim() };
}

/**
 * What a gateway call needs, which is less than a whole `ToolContext`.
 *
 * The API's option-set resolver has no job, no artifacts and no credentials —
 * it has a guarded HTTP client and an abort signal, and that is enough to read
 * Flow's option catalogue for the node inspector's dropdown. A `ToolContext`
 * here would have made the list a thing only the worker could fetch.
 */
export interface GatewayDeps {
  http: HttpClient;
  signal: AbortSignal;
  /** Optional: every call writes one line naming the route, status and time. */
  logger?: Pick<Logger, 'info' | 'warn'>;
}

export interface GatewayCall {
  wrapper: WrapperPrefix;
  /** The path after the wrapper prefix, e.g. `/v1/video`. */
  path: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  timeoutMs?: number;
  /** Which attempt of the enclosing job this is, for the default retry wait. */
  attempt?: number;
  /** Whether the route spends quota, when the path alone does not say. */
  media?: boolean;
}

/** Everything a call produced, for nodes that report where an answer came from. */
export interface GatewayResponse<T> {
  data: T;
  status: number;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  durationMs: number;
  /** Which of the provider's accounts answered, when the body says. */
  account: string | null;
}

/**
 * One JSON call to the gateway, with the failures named.
 *
 * The classification is `errors.ts`, and it is by the gateway's `code`, not
 * the status: a `503 busy` is a minute's wait and a `401 signed_out` is a
 * person's job, and the status alone told neither apart from its neighbour.
 */
export async function callGateway<T>(
  ctx: GatewayDeps,
  gateway: Gateway,
  call: GatewayCall,
): Promise<T> {
  return (await gatewayRequest<T>(ctx, gateway, call)).data;
}

/**
 * The guard's refusal, wherever it sits. A URL-level refusal is thrown as is;
 * a connect-time one is raised inside undici's lookup and arrives wrapped, as
 * `fetch failed` with the refusal as its `cause`.
 */
function blockedCauseOf(error: unknown): HttpBlockedError | null {
  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    if (current instanceof HttpBlockedError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export async function gatewayRequest<T>(
  ctx: GatewayDeps,
  gateway: Gateway,
  call: GatewayCall,
): Promise<GatewayResponse<T>> {
  const url = `${gateway.baseUrl}/${call.wrapper}${call.path}`;
  const method = call.method ?? (call.body === undefined ? 'GET' : 'POST');
  const where = `${method} /${call.wrapper}${call.path}`;
  const startedAt = Date.now();

  let response;
  try {
    response = await ctx.http.request(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(gateway.apiKey ? { 'x-api-key': gateway.apiKey } : {}),
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      signal: ctx.signal,
      timeoutMs: call.timeoutMs ?? CALL_TIMEOUT_MS,
      maxResponseBytes: MAX_RESPONSE_BYTES,
    });
  } catch (cause) {
    // A refused connection is the gateway being down or moved, which is worth
    // retrying: the worker may outlive a restart of it. A cancelled call must
    // stay a cancellation, though — the http client aborts with the signal.
    if (ctx.signal.aborted) throw cause;
    // The SSRF guard refusing the address is configuration, not an outage —
    // it would refuse it for the whole six hours an outage is waited out.
    const blocked = blockedCauseOf(cause);
    if (blocked) {
      throw new ToolPermanentError(`The AI gateway at ${gateway.baseUrl} is blocked by the outbound request guard: ${blocked.message}`, cause, {
        remediation:
          'A gateway on a private address (loopback, LAN, a compose hostname) needs its host in HTTP_ALLOWED_HOSTS.',
      });
    }
    ctx.logger?.warn(`${where} → no answer after ${Date.now() - startedAt}ms: ${(cause as Error).message}`);
    throw new ToolTransientError(
      `Could not reach the AI gateway at ${gateway.baseUrl}: ${(cause as Error).message}`,
      cause,
      {
        code: FailureCode.UPSTREAM_DOWN,
        remediation:
          'Check the gateway is running (`./serve.sh status` on its machine), and that its host is in HTTP_ALLOWED_HOSTS if it is on a private address. The node waits and resumes once the gateway answers.',
      },
    );
  }

  const durationMs = Date.now() - startedAt;
  const text = response.body?.toString('utf8') ?? '';

  if (response.status >= 200 && response.status < 300) {
    let data: T;
    if (text === '') {
      data = undefined as T;
    } else {
      try {
        data = JSON.parse(text) as T;
      } catch (cause) {
        throw new ToolPermanentError(
          `The gateway answered ${where} with something that is not JSON.`,
          cause,
          { remediation: `Open ${gateway.baseUrl}/docs — the route may have moved or the gateway may be behind a proxy that answered instead.` },
        );
      }
    }
    // A generate/music call that ran past the proxy's 120 s streams heartbeat
    // bytes and can only report a late failure in the body: `200 {error}`.
    // Route it through the same classifier a 5xx would take.
    // Not on a job body, though: `GET /<w>/v1/video/{id}` answers 200 with
    // `status: "failed"` *and* the reason in `error`, and that is the poller's
    // verdict to read (§A4). Throwing here hid it — every failed job read as
    // an unreadable poll, the node waited out its whole deadline, and the
    // "avoid the account that failed" retry never happened.
    const lateError = (data as { error?: unknown } | undefined)?.['error'];
    const isJobBody = typeof (data as { status?: unknown } | undefined)?.['status'] === 'string';
    if (typeof lateError === 'string' && lateError !== '' && !isJobBody) {
      const failure = parseFailure(502, response.headers, JSON.stringify({ detail: lateError }));
      ctx.logger?.warn(`${where} → 200 with late error in ${durationMs}ms: ${lateError.slice(0, 300)}`);
      throw withFailure(
        classifyFailure(failure, {
          wrapper: call.wrapper,
          path: call.path,
          baseUrl: gateway.baseUrl,
          media: call.media ?? isMediaRoute(call.path),
          ...(call.attempt === undefined ? {} : { attempt: call.attempt }),
        }),
        failure,
      );
    }
    const account = accountOf(data);
    ctx.logger?.info(
      `${where} → ${response.status} in ${durationMs}ms${account ? ` (account ${account})` : ''}`,
    );
    return { data, status: response.status, headers: response.headers, durationMs, account };
  }

  const failure = parseFailure(response.status, response.headers, text);
  ctx.logger?.warn(
    `${where} → ${response.status}${failure.code ? ` ${failure.code}` : ''} in ${durationMs}ms` +
      `${failure.retryAfterMs !== null ? `, Retry-After ${Math.round(failure.retryAfterMs / 1000)}s` : ''}` +
      `${failure.detail ? `: ${failure.detail.slice(0, 300)}` : ''}`,
  );
  throw withFailure(
    classifyFailure(failure, {
      wrapper: call.wrapper,
      path: call.path,
      baseUrl: gateway.baseUrl,
      media: call.media ?? isMediaRoute(call.path),
      ...(call.attempt === undefined ? {} : { attempt: call.attempt }),
    }),
    failure,
  );
}

/** The parsed failure travels on the error, so a node can report its `code`. */
export interface GatewayError extends Error {
  gateway?: GatewayFailure;
}

function withFailure<E extends Error>(error: E, failure: GatewayFailure): E & GatewayError {
  return Object.assign(error, { gateway: failure });
}

export function gatewayFailureOf(error: unknown): GatewayFailure | null {
  if (error && typeof error === 'object' && 'gateway' in error) {
    const failure = (error as GatewayError).gateway;
    return failure ?? null;
  }
  return null;
}

function accountOf(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const account = (data as { account?: unknown }).account;
  return typeof account === 'string' && account !== '' ? account : null;
}

/** FastAPI puts the human-readable reason in `detail`; a 422 makes it a list. */
export function detailOf(text: string): string {
  return parseFailure(0, {}, text).detail;
}
