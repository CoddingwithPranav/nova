import { SetMetadata } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';

export const IS_INTERNAL_KEY = 'isInternal';

/**
 * Marks a route the worker calls on its own behalf.
 *
 * Such a route accepts, besides a session or an API key, the lab's shared
 * internal token. It exists because the worker is not a user and has no API
 * key: the Discord listener posted decisions with `HOMELAB_API_KEY`, which
 * `deploy.sh` filled with a random token whose hash was never stored in the
 * `ApiKey` table — so every click in Discord was a 401, logged once by the
 * worker and never seen by anyone. Scoped to marked routes only, so the token
 * is not a skeleton key for the whole API.
 */
export const Internal = () => SetMetadata(IS_INTERNAL_KEY, true);

/**
 * The token the API and worker share.
 *
 * `HOMELAB_API_KEY` is the fallback because every existing deployment already
 * has one in the `.env` both containers read, so a deploy of this fix works
 * without anyone editing configuration first.
 */
export function internalTokenOf(env: NodeJS.ProcessEnv | Record<string, string | undefined>) {
  for (const name of ['INTERNAL_API_TOKEN', 'HOMELAB_API_KEY']) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** Constant-time comparison of an `Authorization` header with the token. */
export function matchesInternalToken(header: string | undefined, expected: string | undefined) {
  if (!expected || !header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice('Bearer '.length).trim());
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
