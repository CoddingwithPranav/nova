import { describe, expect, it } from 'vitest';
import { OAuthService } from './oauth.service.js';
import type { AppConfig } from '../config.js';

/**
 * The callback URL, which was wrong in production and silently so.
 *
 * `deploy.sh` sets `BETTER_AUTH_URL` to the bare origin — it has to, because
 * Better Auth builds its router path from that value's path plus its own
 * `basePath`, and anything else makes every auth route 404. The API is mounted
 * behind `/api`. So a callback derived from the origin pointed at a page that
 * does not exist, Google redirected there, and the YouTube grant could never
 * complete. Nothing logged an error: the failure was a 404 on somebody else's
 * redirect.
 */

function service(config: Partial<AppConfig>): OAuthService {
  // Only `config` is read by `redirectUri`, so nothing else is constructed:
  // standing up the credential service, the queue and Redis to assert a string
  // would test the wiring instead of the rule.
  return new OAuthService(undefined as never, undefined as never, config as AppConfig);
}

describe('the OAuth redirect URI', () => {
  it('keeps the path the API is actually mounted behind', () => {
    // The regression. `new URL('/credentials/...', 'https://lab.example/api')`
    // discards the `/api` — which is exactly how this shipped.
    expect(service({ API_PUBLIC_URL: 'https://lab.example/api' }).redirectUri()).toBe(
      'https://lab.example/api/credentials/oauth/callback',
    );
  });

  it('is unaffected by a trailing slash on the configured base', () => {
    expect(service({ API_PUBLIC_URL: 'https://lab.example/api/' }).redirectUri()).toBe(
      'https://lab.example/api/credentials/oauth/callback',
    );
  });

  it('falls back to BETTER_AUTH_URL, so a laptop needs no new setting', () => {
    // In development the API answers at its own origin with no prefix, and the
    // two values genuinely are the same.
    expect(service({ BETTER_AUTH_URL: 'http://localhost:3001' }).redirectUri()).toBe(
      'http://localhost:3001/credentials/oauth/callback',
    );
  });

  it('prefers API_PUBLIC_URL when both are set and they disagree', () => {
    // Which is the deployed case: the origin for Better Auth, the prefixed URL
    // for everything that has to be reachable.
    expect(
      service({
        BETTER_AUTH_URL: 'https://lab.example',
        API_PUBLIC_URL: 'https://lab.example/api',
      }).redirectUri(),
    ).toBe('https://lab.example/api/credentials/oauth/callback');
  });
});
