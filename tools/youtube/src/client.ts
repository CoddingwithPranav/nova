import { ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';

/**
 * The YouTube Data and Analytics APIs, over `ctx.http`.
 *
 * Written directly rather than through `googleapis`. That package is enormous,
 * it opens its own sockets — so every call would leave the guarded client, and
 * with it the SSRF policy, the size cap and cancellation — and its stream
 * upload is *not* the resumable protocol, which is the one thing the publisher
 * actually needs it for.
 */

export const DATA_API = 'https://www.googleapis.com/youtube/v3';
export const UPLOAD_API = 'https://www.googleapis.com/upload/youtube/v3';
export const ANALYTICS_API = 'https://youtubeanalytics.googleapis.com/v2';

/**
 * How YouTube's quota is actually spent, verified 2026-08-28.
 *
 * The numbers changed twice in 2026 and the old folklore is badly wrong:
 * `videos.insert` used to cost ~1600 units of a 10 000/day pool, which made
 * six uploads a day the ceiling. It now costs **1 unit against its own
 * 100-calls-a-day bucket**, and `search.list` has its own 100-a-day bucket
 * too.
 *
 * **Search is now the scarce resource, not upload.** That inverts how a
 * research node should be built: `playlistItems.list` and `videos.list` cost 1
 * unit from the general pool and are unlimited by comparison, so the node
 * reaches for those wherever it can.
 */
export const QUOTA_COST: Record<string, { units: number; bucket: 'search' | 'upload' | 'general' }> =
  {
    'search.list': { units: 1, bucket: 'search' },
    'videos.list': { units: 1, bucket: 'general' },
    'videos.insert': { units: 1, bucket: 'upload' },
    'videos.update': { units: 50, bucket: 'general' },
    'channels.list': { units: 1, bucket: 'general' },
    'playlistItems.list': { units: 1, bucket: 'general' },
    'playlistItems.insert': { units: 50, bucket: 'general' },
    'thumbnails.set': { units: 50, bucket: 'general' },
    // The Analytics API has its own quota, separate from the Data API's.
    'reports.query': { units: 0, bucket: 'general' },
  };

export interface Auth {
  /** An OAuth access token. Required for anything that writes or is private. */
  accessToken?: string | undefined;
  /** An API key. Enough for public reads, and it spends no OAuth grant. */
  apiKey?: string | undefined;
}

export async function callYouTube(
  ctx: ToolContext,
  input: {
    base?: string;
    path: string;
    method?: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
    auth: Auth;
    /** For the quota message when this call is the one that runs out. */
    operation?: string;
    /**
     * Statuses that are an answer rather than a failure — a delete's 404 is
     * "already gone". Such a response resolves to `{ status }`.
     */
    accept?: readonly number[];
  },
): Promise<unknown> {
  const url = new URL(`${input.base ?? DATA_API}${input.path}`);
  for (const [key, value] of Object.entries(input.query ?? {})) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }

  // The key goes in the query because that is the only place Google accepts
  // one; the token goes in a header because that is the only place Google
  // accepts *that*. A key in a URL is why `ctx.logger` redacts by value shape
  // as well as by field name.
  if (!input.auth.accessToken && input.auth.apiKey) {
    url.searchParams.set('key', input.auth.apiKey);
  }

  const response = await ctx.http.request(url.toString(), {
    method: input.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(input.auth.accessToken ? { authorization: `Bearer ${input.auth.accessToken}` } : {}),
      ...(input.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
    signal: ctx.signal,
    timeoutMs: 60_000,
    maxResponseBytes: 16 * 1024 * 1024,
  });

  const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
  let payload: unknown = null;
  try {
    payload = raw ? JSON.parse(raw) : null;
  } catch {
    if (response.status >= 200 && response.status < 300) {
      throw new ToolTransientError('YouTube returned a body that was not JSON');
    }
  }

  if (input.accept?.includes(response.status)) return { status: response.status };
  assertOk(response.status, payload, input.operation);
  return payload;
}

interface GoogleError {
  error?: {
    message?: string;
    errors?: Array<{ reason?: string; message?: string }>;
  };
}

/**
 * Classifies a YouTube failure.
 *
 * The `reason` field matters far more than the status here: a 403 is a spent
 * quota, a disabled API, a channel that is not verified, or a genuinely
 * forbidden action, and those want four different things said.
 */
export function assertOk(status: number, payload: unknown, operation?: string): void {
  if (status >= 200 && status < 300) return;

  const error = (payload as GoogleError | null)?.error;
  const reason = error?.errors?.[0]?.reason ?? '';
  const message = error?.message ?? `YouTube answered ${status}`;

  if (status === 401) {
    throw new ToolPermanentError('YouTube rejected the credential.', undefined, {
      remediation: 'Reconnect the YouTube account in Settings → Integrations.',
    });
  }

  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
    const cost = operation ? QUOTA_COST[operation] : undefined;
    // Naming *which* bucket ran out is the whole point: a search bucket
    // exhausted at 100 calls looks identical to a general quota problem from
    // the status alone, and the two have completely different answers.
    throw new ToolPermanentError(
      cost?.bucket === 'search'
        ? 'The YouTube search quota is spent for today — it is capped at 100 searches a day, separately from everything else.'
        : cost?.bucket === 'upload'
          ? 'The YouTube upload quota is spent for today — it is capped at 100 uploads a day.'
          : 'The YouTube API quota is spent for today.',
      undefined,
      {
        remediation:
          cost?.bucket === 'search'
            ? 'Search has its own small daily bucket. Use "List channel videos", which reads a playlist for a single unit from the general pool instead.'
            : 'Quotas reset at midnight Pacific time. Request more in the Google Cloud console if this is routine.',
      },
    );
  }

  if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded' || status === 429) {
    throw new ToolTransientError('YouTube is rate limiting this account.');
  }

  if (reason === 'accessNotConfigured') {
    throw new ToolPermanentError(message, undefined, {
      remediation:
        'Enable the YouTube Data API v3 (and the YouTube Analytics API, for analytics) on this Google Cloud project.',
    });
  }

  if (reason === 'forbidden' || status === 403) {
    throw new ToolPermanentError(message, undefined, {
      remediation:
        'The connected account may not own this channel, or the grant may be missing a scope. Reconnect in Settings → Integrations.',
    });
  }

  if (status === 404) {
    throw new ToolPermanentError(message, undefined, {
      remediation: 'Check the id — a private or deleted video answers 404 as well.',
    });
  }

  if (status >= 500) throw new ToolTransientError(message);

  throw new ToolPermanentError(message, undefined, {
    remediation: 'Check the values on this node.',
  });
}

/** `PT1H2M3S` → seconds. YouTube reports durations only in ISO 8601. */
export function parseDuration(value: unknown): number {
  if (typeof value !== 'string') return 0;
  const match = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value);
  if (!match) return 0;
  const [, days, hours, minutes, seconds] = match;
  return (
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0)
  );
}

/** Counts arrive as strings, and are absent entirely when hidden. */
export function toCount(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The largest thumbnail the response offers. */
export function bestThumbnail(thumbnails: unknown): string {
  if (thumbnails === null || typeof thumbnails !== 'object') return '';
  const sizes = ['maxres', 'standard', 'high', 'medium', 'default'];
  for (const size of sizes) {
    const entry = (thumbnails as Record<string, unknown>)[size];
    if (entry !== null && typeof entry === 'object') {
      const url = (entry as { url?: unknown }).url;
      if (typeof url === 'string') return url;
    }
  }
  return '';
}
