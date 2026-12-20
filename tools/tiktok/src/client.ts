import { ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';

/**
 * TikTok's Content Posting and Display APIs, over `ctx.http`.
 *
 * Every response is a 200-or-not with an `error` object whose `code` is `ok`
 * on success — so a request is judged by that code, not only by its status.
 */

export const TIKTOK_API = 'https://open.tiktokapis.com/v2';

export interface TikTokError {
  code?: string;
  message?: string;
  log_id?: string;
}

export async function tiktok(
  ctx: ToolContext,
  input: {
    path: string;
    token: string;
    body?: unknown;
    query?: Record<string, string>;
    /** POST for everything but the Display API's `user/info`, which is a GET. */
    method?: 'GET' | 'POST';
    what: string;
  },
): Promise<Record<string, unknown>> {
  const url = new URL(`${TIKTOK_API}${input.path}`);
  for (const [key, value] of Object.entries(input.query ?? {})) url.searchParams.set(key, value);

  const method = input.method ?? 'POST';
  const response = await ctx.http.request(url.toString(), {
    method,
    headers: {
      authorization: `Bearer ${input.token}`,
      accept: 'application/json',
      ...(method === 'POST' ? { 'content-type': 'application/json; charset=UTF-8' } : {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify(input.body ?? {}) } : {}),
    signal: ctx.signal,
    timeoutMs: 60_000,
    maxResponseBytes: 4 * 1024 * 1024,
  });

  const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
  let payload: Record<string, unknown> = {};
  try {
    payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    if (response.status < 500) throw new ToolTransientError(`TikTok returned a body that was not JSON (${input.what})`);
  }
  const error = payload['error'] as TikTokError | undefined;
  if (response.status >= 200 && response.status < 300 && (!error?.code || error.code === 'ok')) {
    return (payload['data'] as Record<string, unknown> | undefined) ?? {};
  }
  throw classifyTikTokError(response.status, error ?? {}, input.what);
}

/**
 * TikTok's error codes, as a publisher needs them.
 *
 * `spam_risk_too_many_posts` is the one worth naming: TikTok caps posts per
 * account per day, and a retry an hour later is the only answer — which for a
 * publisher that must not run twice means a person, not the scheduler.
 */
export function classifyTikTokError(status: number, error: TikTokError, what: string): Error {
  const code = error.code ?? '';
  // The code is kept beside the message: "Please review our integration
  // guidelines" is TikTok's wording for several distinct refusals, and the
  // code is the only thing that tells them apart.
  const message = `${what}: ${error.message || code || `TikTok answered ${status}`}${
    code && error.message && !error.message.includes(code) ? ` (${code})` : ''
  }`;

  if (code === 'access_token_invalid' || code === 'scope_not_authorized' || status === 401) {
    return new ToolPermanentError(message, undefined, {
      remediation:
        code === 'scope_not_authorized'
          ? 'The connection is missing a permission. Add the scope to your TikTok app, then press Connect again.'
          : 'Press Connect on the TikTok account in Settings → Integrations.',
    });
  }
  if (code === 'spam_risk_too_many_posts' || code === 'spam_risk_too_many_pending_share') {
    return new ToolPermanentError(message, undefined, {
      remediation: 'TikTok has capped posting on this account for today. Try again tomorrow.',
    });
  }
  if (
    code === 'unaudited_client_can_only_post_to_private_accounts' ||
    code === 'privacy_level_option_mismatch' ||
    // The wording TikTok gives an unaudited app posting to a public account,
    // whatever privacy level the post asked for: the *account* must be
    // private until the app passes review.
    /integration guidelines/i.test(error.message ?? '')
  ) {
    return new ToolPermanentError(message, undefined, {
      remediation:
        'Until your TikTok app passes its audit it can only post to a private account. In the TikTok app: Settings and privacy → Privacy → Private account, on. Then retry the node.',
    });
  }
  if (code === 'rate_limit_exceeded' || status === 429 || status >= 500 || code === 'internal_error') {
    return new ToolTransientError(message);
  }
  return new ToolPermanentError(message, undefined, { remediation: 'Check the values on this node.' });
}

/**
 * How to cut a file into the chunks TikTok accepts.
 *
 * At least 5 MB and at most 64 MB each; the count is the size divided by the
 * chunk size, rounded *down*, with the remainder riding on the last chunk
 * (which may reach 128 MB). A file under 5 MB goes whole.
 */
export function chunkPlan(size: number, preferred = 10 * 1024 * 1024) {
  const MIN = 5 * 1024 * 1024;
  // One chunk must be exactly the file. A 7 MB short announced as one 10 MB
  // chunk was refused as "The chunk size is invalid": a chunk may not be
  // larger than the video, whatever the 5–64 MB rule says about size alone.
  if (size <= Math.max(MIN, preferred)) return { chunkSize: size, count: 1 };
  const chunkSize = Math.min(64 * 1024 * 1024, Math.max(MIN, preferred));
  const count = Math.max(1, Math.floor(size / chunkSize));
  return { chunkSize, count };
}

/** The byte range of chunk `index` under a plan: the last one takes the remainder. */
export function chunkRange(size: number, plan: { chunkSize: number; count: number }, index: number) {
  const start = index * plan.chunkSize;
  const end = index === plan.count - 1 ? size - 1 : start + plan.chunkSize - 1;
  return { start, end };
}

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
