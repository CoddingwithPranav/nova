import {
  ToolPermanentError,
  ToolTransientError,
  type ToolContext,
} from '@homelab/tool-sdk';
import { skipBytes } from './skip.js';

/**
 * Meta's Graph API — Instagram and Facebook — over `ctx.http`.
 *
 * Two hosts. An Instagram Login token (`IGAA…`) speaks to `graph.instagram.com`;
 * a Facebook Page token speaks to `graph.facebook.com`. Sending one to the
 * other's host is an "Invalid OAuth access token" that reads like a revoked
 * grant. Video bytes go to a third, `rupload.facebook.com`, for both.
 *
 * Pinned to one Graph version. Meta retires a version about two years after
 * release and changes metrics between them — v25 retired Page reach and video
 * impressions in June 2026 — so the version is a decision, not a default.
 */

export const GRAPH_VERSION = 'v26.0';
export const IG_GRAPH = `https://graph.instagram.com/${GRAPH_VERSION}`;
export const FB_GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
export const RUPLOAD = 'https://rupload.facebook.com';

export interface MetaError {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  error_user_title?: string;
  error_user_msg?: string;
  is_transient?: boolean;
}

/** Meta has restricted the app itself — every account, every route. */
export class MetaAppRestrictedError extends ToolPermanentError {
  constructor(message: string) {
    super(message, undefined, {
      remediation:
        'Meta has restricted this app for a policy violation. Open developers.facebook.com → your app → ' +
        'Alerts / Required actions, resolve what it names, then reconnect the accounts. Posting again before that is what gets the app disabled.',
    });
    this.name = 'MetaAppRestrictedError';
  }
}

/** The post is no longer on the platform. */
export class MetaObjectGoneError extends ToolPermanentError {
  constructor(message: string) {
    super(message, undefined, {
      remediation: 'The post is no longer on the platform — removed by Meta, or deleted in the app.',
    });
    this.name = 'MetaObjectGoneError';
  }
}

/** The post status an error stands for, when it stands for one. */
export function unavailable(error: unknown): 'REMOVED' | 'BLOCKED' | null {
  if (error instanceof MetaObjectGoneError) return 'REMOVED';
  if (error instanceof MetaAppRestrictedError) return 'BLOCKED';
  return null;
}

export async function graph(
  ctx: ToolContext,
  input: {
    url: string;
    method?: 'GET' | 'POST' | 'DELETE';
    token: string;
    query?: Record<string, string | number | boolean | undefined>;
    /** Sent form-encoded, which every Graph write accepts. */
    form?: Record<string, string | number | boolean | undefined>;
    what: string;
  },
): Promise<Record<string, unknown>> {
  const url = new URL(input.url);
  // In the query, which every Graph host accepts — graph.instagram.com's
  // documentation shows nothing else. The worker's logger redacts every
  // resolved secret by value, so a URL that reaches a log line is scrubbed.
  url.searchParams.set('access_token', input.token);
  for (const [key, value] of Object.entries(input.query ?? {})) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(input.form ?? {})) {
    if (value !== undefined && value !== '') form.set(key, String(value));
  }

  const response = await ctx.http.request(url.toString(), {
    method: input.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(input.form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
    },
    ...(input.form ? { body: form.toString() } : {}),
    signal: ctx.signal,
    timeoutMs: 60_000,
    maxResponseBytes: 8 * 1024 * 1024,
  });

  return parseMeta(response.status, response.body, input.what);
}

export function parseMeta(status: number, body: Buffer | undefined, what: string): Record<string, unknown> {
  const raw = (body ?? Buffer.alloc(0)).toString('utf8');
  let payload: Record<string, unknown> = {};
  try {
    payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    if (status >= 200 && status < 300) throw new ToolTransientError(`Meta returned a body that was not JSON (${what})`);
  }
  const error = payload['error'] as MetaError | undefined;
  if (status >= 200 && status < 300 && !error) return payload;
  throw classifyMetaError(status, error ?? {}, what);
}

/**
 * Meta's error table, as far as a publisher needs it.
 *
 * The status says little — nearly everything is a 400. The `code` and
 * `is_transient` say what to do: 190 is a token that no longer works (a
 * person must reconnect), 4/17/32/613 are rate limits (wait), 1 and 2 are
 * Meta having trouble (retry), and the 2207xxx subcodes are Instagram refusing
 * this particular video (fix the file).
 */
export function classifyMetaError(status: number, error: MetaError, what: string): Error {
  const detail = error.error_user_msg ?? error.message ?? `Meta answered ${status}`;
  const message = `${what}: ${detail}`;
  const code = error.code ?? 0;

  if (code === 190 || status === 401) {
    return new ToolPermanentError(message, undefined, {
      remediation: 'The account needs reconnecting — press Connect on it in Settings → Integrations.',
    });
  }
  // Enforcement, not permissions. Meta answers this — as code 200, the same
  // code a missing scope gets — once it has restricted the *app* for a policy
  // violation, and every route the app touches says it at once. Reconnecting
  // changes nothing; an app administrator has to answer the Required Actions.
  // Facebook words the same restriction differently: "Cannot call API for
  // app … on behalf of user …" — seen on every Page read the hour Instagram
  // began answering "API access blocked", for the same app.
  if (/API access blocked|Cannot call API for app/i.test(detail)) {
    return new MetaAppRestrictedError(message);
  }
  // The object is gone: removed by Meta, or deleted in the app. Code 100 with
  // subcode 33 is how Graph says "does not exist" for an id the token could
  // read yesterday, and it is what a stats reader must record rather than skip.
  if (code === 100 && error.error_subcode === 33) {
    return new MetaObjectGoneError(message);
  }
  if ([4, 17, 32, 613, 80001, 80002].includes(code) || status === 429) {
    return new ToolTransientError(`${message} (rate limited)`);
  }
  if (error.is_transient || code === 1 || code === 2 || status >= 500) {
    return new ToolTransientError(message);
  }
  if (code === 10 || (code >= 200 && code < 300)) {
    return new ToolPermanentError(message, undefined, {
      remediation:
        'The connection is missing a permission. Reconnect and approve every permission the consent screen asks for.',
    });
  }
  if (code === 9 || code === 368) {
    return new ToolPermanentError(message, undefined, {
      remediation: 'Meta has limited this account from posting for now. Try again later from the app to see why.',
    });
  }
  if (error.error_subcode && String(error.error_subcode).startsWith('2207')) {
    return new ToolPermanentError(message, undefined, {
      remediation:
        'Instagram refused the video itself. Reels want MP4 (H.264, AAC), 9:16, 3–90 seconds, under 300 MB.',
    });
  }
  return new ToolPermanentError(message, undefined, {
    remediation: 'Check the values on this node.',
  });
}

/**
 * Sends a stored video to `rupload.facebook.com` — the same resumable upload
 * for an Instagram Reel and a Facebook Reel.
 *
 * Streamed from object storage, never read into memory. `offset` resumes an
 * interrupted upload from the byte Meta already has.
 */
export async function ruploadVideo(
  ctx: ToolContext,
  input: { url: string; token: string; artifactId: string; offset?: number; what: string },
): Promise<Record<string, unknown>> {
  const artifact = await ctx.readArtifact(input.artifactId);
  const offset = input.offset ?? 0;
  const body = offset > 0 ? artifact.stream.pipe(skipBytes(offset)) : artifact.stream;

  const response = await ctx.http.request(input.url, {
    method: 'POST',
    headers: {
      // Not `Bearer`: rupload wants the word OAuth, and says "invalid token"
      // to anything else.
      authorization: `OAuth ${input.token}`,
      offset: String(offset),
      file_size: String(artifact.bytes),
      'content-type': 'application/octet-stream',
      'content-length': String(artifact.bytes - offset),
    },
    body,
    signal: ctx.signal,
    // A large video over a domestic uplink.
    timeoutMs: 60 * 60_000,
    maxResponseBytes: 1024 * 1024,
  });
  return parseMeta(response.status, response.body, input.what);
}

/** Waits between polls, honouring cancellation. */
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

/** A Graph count, which may be absent, a number, or a numeric string. */
export function count(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : null;
}
