import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * A time-limited, unauthenticated link to one artifact's bytes.
 *
 * Nothing in the lab is publicly reachable by design: the artifact content
 * route wants a session. But some providers will only *fetch* — the Reels
 * API behind Instagram Login takes a `video_url` and has no upload at all
 * (its resumable upload exists only for apps on Facebook Login) — so a tool
 * that must publish there needs a URL the provider can read for a few
 * minutes. This is that URL: the id, an expiry, and an HMAC over both under
 * the token the worker and the API already share (`INTERNAL_API_TOKEN`).
 * The worker mints it through `ctx.shareArtifact`; the API's `/shared` route
 * verifies it and serves the bytes exactly as `/content` would.
 *
 * Domain-separated from the token's other use (a bearer on `@Internal()`
 * routes) by the prefix, so a captured link is not a bearer and vice versa.
 */

const DOMAIN = 'homelab-artifact-share:v1';

export function signShare(input: { id: string; exp: number }, secret: string): string {
  return createHmac('sha256', secret).update(`${DOMAIN}\n${input.id}\n${input.exp}`).digest('base64url');
}

export function verifyShare(
  input: { id: string; exp: number; sig: string },
  secret: string,
  now: number = Date.now(),
): boolean {
  if (!Number.isFinite(input.exp) || now > input.exp) return false;
  const expected = Buffer.from(signShare({ id: input.id, exp: input.exp }, secret));
  const given = Buffer.from(input.sig);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** `https://host/api/artifacts/<id>/shared?exp=…&sig=…` — the `/api` survives. */
export function shareUrl(input: { apiPublicUrl: string; id: string; exp: number; sig: string }): string {
  const url = new URL(`artifacts/${input.id}/shared`, `${input.apiPublicUrl.replace(/\/+$/, '')}/`);
  url.searchParams.set('exp', String(input.exp));
  url.searchParams.set('sig', input.sig);
  return url.toString();
}
