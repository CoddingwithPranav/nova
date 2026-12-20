/**
 * Reading "wait this long" out of a rate-limited response.
 *
 * Every provider this lab talks to rate-limits, and no two agree on how they
 * say so. Verified 2026-08-28:
 *
 * | Provider   | What it sends                                              |
 * |------------|------------------------------------------------------------|
 * | Groq       | `retry-after` (429 only), plus `x-ratelimit-reset: "2m59.56s"` |
 * | Tavily     | `retry-after`, in seconds                                  |
 * | GitHub     | `retry-after` on secondary limits; `x-ratelimit-reset` epoch seconds |
 * | Pexels     | `x-ratelimit-reset`, epoch seconds                         |
 * | Cloudflare | nothing documented                                         |
 * | Jina       | nothing documented                                         |
 *
 * Half of them tell you nothing, so a header is treated as a hint that
 * improves the guess rather than as a required input. The fallback always
 * works; the headers only make it sharper.
 *
 * **Nothing here sleeps.** It computes a duration and hands it back. A tool
 * that sleeps through a rate limit is holding a resource reservation in order
 * to do nothing, which blocks every other job waiting on that budget — so the
 * caller throws `ToolTransientError` and lets the worker's retry path wait,
 * outside admission. See docs/resource-scheduler.md.
 */

/** Anything header-shaped: the `HttpResponse.headers` record, or a `Headers`. */
export interface HeaderLookup {
  get(name: string): string | null | undefined;
}

export type HeaderSource = HeaderLookup | Record<string, string | undefined>;

function header(source: HeaderSource, name: string): string | null {
  if (typeof (source as HeaderLookup).get === 'function') {
    return (source as HeaderLookup).get(name) ?? null;
  }
  const record = source as Record<string, string | undefined>;
  // Header names are case-insensitive and the two shapes disagree about
  // casing, so look the name up rather than trusting the caller's spelling.
  const found = Object.keys(record).find((key) => key.toLowerCase() === name.toLowerCase());
  return found === undefined ? (null) : (record[found] ?? null);
}

/**
 * Milliseconds until a `Retry-After` elapses, or null if there isn't a usable one.
 *
 * RFC 9110 allows either delta-seconds or an HTTP-date, and providers send both.
 */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;

  const seconds = Number(value.trim());
  if (Number.isFinite(seconds)) return seconds <= 0 ? 0 : Math.round(seconds * 1000);

  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

/**
 * Milliseconds until an `x-ratelimit-reset` elapses.
 *
 * Three incompatible conventions in the wild, disambiguated by magnitude and
 * shape rather than by provider — a per-provider switch here would be a second
 * place each provider is described:
 *
 * - `"2m59.56s"` — a duration (Groq).
 * - `1790000000` — epoch **seconds**, if it is large enough to be a date.
 * - `1790000000000` — epoch **milliseconds**, if larger still.
 * - `59` — otherwise a plain delta in seconds.
 */
export function parseRateLimitReset(
  value: string | null | undefined,
  now = Date.now(),
): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const raw = value.trim();

  const duration = parseDuration(raw);
  if (duration !== null) return duration;

  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric < 0) return null;

  // 1e12 ms is 2001; 1e9 s is 2001. Anything below is far too small to be a
  // date and is therefore a delta.
  if (numeric > 1e12) return Math.max(0, numeric - now);
  if (numeric > 1e9) return Math.max(0, numeric * 1000 - now);
  return Math.round(numeric * 1000);
}

/** `"2m59.56s"`, `"7.66s"`, `"1h2m3s"`, `"500ms"` → milliseconds. */
function parseDuration(raw: string): number | null {
  if (!/^(\d+(?:\.\d+)?(?:ms|h|m|s))+$/i.test(raw)) return null;

  let total = 0;
  // `ms` first: matching `m` first would read "500ms" as 500 minutes.
  for (const match of raw.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/gi)) {
    const amount = match[1];
    const unit = match[2];
    if (amount === undefined || unit === undefined) return null;
    const value = Number(amount);
    if (!Number.isFinite(value)) return null;
    switch (unit.toLowerCase()) {
      case 'ms':
        total += value;
        break;
      case 's':
        total += value * 1000;
        break;
      case 'm':
        total += value * 60_000;
        break;
      case 'h':
        total += value * 3_600_000;
        break;
    }
  }
  return Math.round(total);
}

export interface BackoffOptions {
  /** 1-based. The first attempt has already happened when this is called. */
  attempt: number;
  baseMs?: number;
  maxMs?: number;
  /** Injectable so the tests are not flaky. */
  random?: () => number;
}

export const DEFAULT_BASE_MS = 1_000;
export const DEFAULT_MAX_MS = 60_000;

/**
 * Exponential backoff with full jitter.
 *
 * Full jitter — a uniform draw from `[0, delay]` rather than `delay ± a bit` —
 * because the failure this guards against is several nodes of one workflow
 * hitting the same provider's limit at the same instant and then retrying in
 * lockstep forever. Spreading them across the whole window is what breaks the
 * convoy; a narrow jitter band merely blurs it.
 */
export function backoffMs(options: BackoffOptions): number {
  const base = options.baseMs ?? DEFAULT_BASE_MS;
  const max = options.maxMs ?? DEFAULT_MAX_MS;
  const attempt = Math.max(1, Math.floor(options.attempt));
  const random = options.random ?? Math.random;

  // Cap the exponent before the multiply: 2 ** 1024 is Infinity, and
  // Infinity * base stays Infinity through the Math.min below.
  const ceiling = Math.min(max, base * 2 ** Math.min(attempt - 1, 30));
  return Math.round(random() * ceiling);
}

export interface RateLimitWaitOptions extends BackoffOptions {
  headers?: HeaderSource | undefined;
  now?: number;
}

export interface RateLimitWait {
  waitMs: number;
  /** Which signal produced it — worth recording on the job. */
  source: 'retry-after' | 'ratelimit-reset' | 'backoff';
  /** True when the provider asked for longer than `maxMs` allows. */
  capped: boolean;
}

/**
 * How long to wait after a rate-limited response, and why.
 *
 * The provider's own answer is preferred where it gives one, because it knows
 * when its window rolls and a guess does not. It is still capped: a provider
 * answering "come back in four hours" must not turn into a job that holds its
 * place for four hours. Past the cap the caller gives up and lets the failure
 * surface, which an operator can see and act on.
 */
export function rateLimitWait(options: RateLimitWaitOptions): RateLimitWait {
  const max = options.maxMs ?? DEFAULT_MAX_MS;
  const now = options.now ?? Date.now();

  if (options.headers) {
    const retryAfter = parseRetryAfter(header(options.headers, 'retry-after'), now);
    if (retryAfter !== null) {
      return { waitMs: Math.min(retryAfter, max), source: 'retry-after', capped: retryAfter > max };
    }

    const reset = parseRateLimitReset(header(options.headers, 'x-ratelimit-reset'), now);
    if (reset !== null) {
      return { waitMs: Math.min(reset, max), source: 'ratelimit-reset', capped: reset > max };
    }
  }

  return { waitMs: backoffMs(options), source: 'backoff', capped: false };
}

/**
 * Whether a status is worth trying somewhere else.
 *
 * Used by the AI router to decide between "this provider is busy" and "this
 * request is wrong". A 400 or a 401 will be rejected identically by the next
 * provider, so failing over on one turns a single clear error into several
 * confusing ones and burns the fallback budget on the way.
 */
export function isTransientStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}
