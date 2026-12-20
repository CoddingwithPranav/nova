import { describe, expect, it, vi } from 'vitest';
import type { OAuthSpec } from '@homelab/shared';
import { authorizeUrl, exchangeCode, OAuthGrantError, refreshTokens } from './oauth.js';

const SPEC: OAuthSpec = {
  authorizeUrl: 'https://accounts.example.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.example.com/token',
  scopes: ['https://example.com/auth/upload', 'https://example.com/auth/read'],
  accessType: 'offline',
  prompt: 'consent',
  usesPkce: false,
  clientIdParam: 'client_id',
  scopeSeparator: ' ',
  tokenStyle: 'refresh',
};

function http(payload: unknown, status = 200) {
  return {
    request: vi.fn(async () => ({ status, body: Buffer.from(JSON.stringify(payload)) })),
  };
}

describe('authorizeUrl', () => {
  const url = () =>
    new URL(
      authorizeUrl({
        spec: SPEC,
        clientId: 'client-123',
        redirectUri: 'https://lab.example/api/credentials/oauth/callback',
        state: 'nonce-abc',
      }),
    );

  it('asks for a code, with the scopes space-joined as the spec requires', () => {
    const params = url().searchParams;
    expect(params.get('response_type')).toBe('code');
    expect(params.get('client_id')).toBe('client-123');
    expect(params.get('state')).toBe('nonce-abc');
    expect(params.get('scope')).toBe(
      'https://example.com/auth/upload https://example.com/auth/read',
    );
  });

  it('asks for offline access, without which no refresh token is issued', () => {
    // The failure this prevents is subtle: everything works for an hour, and
    // then every scheduled run fails overnight.
    expect(url().searchParams.get('access_type')).toBe('offline');
  });

  it('forces the consent screen, so reconnecting actually reissues a refresh token', () => {
    expect(url().searchParams.get('prompt')).toBe('consent');
  });

  it('omits PKCE parameters unless the provider uses it', () => {
    expect(url().searchParams.get('code_challenge')).toBeNull();

    const withPkce = new URL(
      authorizeUrl({
        spec: { ...SPEC, usesPkce: true },
        clientId: 'c',
        redirectUri: 'https://lab.example/cb',
        state: 's',
        codeChallenge: 'challenge',
      }),
    );
    expect(withPkce.searchParams.get('code_challenge')).toBe('challenge');
    expect(withPkce.searchParams.get('code_challenge_method')).toBe('S256');
  });
});

describe('exchangeCode', () => {
  it('posts the code as a form and returns an absolute expiry', async () => {
    const client = http({
      access_token: 'at-1',
      refresh_token: 'rt-1',
      expires_in: 3600,
      scope: 'https://example.com/auth/upload',
    });

    const before = Date.now();
    const tokens = await exchangeCode(client, {
      spec: SPEC,
      clientId: 'c',
      clientSecret: 's',
      redirectUri: 'https://lab.example/cb',
      code: 'one-time',
    });

    const [, options] = client.request.mock.calls[0]!;
    expect(options.method).toBe('POST');
    expect(options.headers?.['content-type']).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(String(options.body));
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('one-time');

    // Stored as an instant, not a duration: `expires_in` is only meaningful
    // relative to a response nobody kept.
    expect(tokens).toMatchObject({ accessToken: 'at-1', refreshToken: 'rt-1' });
    expect(Date.parse(tokens.expiresAt)).toBeGreaterThanOrEqual(before + 3_600_000);
  });
});

describe('refreshTokens', () => {
  it('exchanges the refresh token', async () => {
    const client = http({ access_token: 'at-2', expires_in: 3600 });
    const tokens = await refreshTokens(client, {
      spec: SPEC,
      clientId: 'c',
      clientSecret: 's',
      refreshToken: 'rt-1',
    });

    const form = new URLSearchParams(String(client.request.mock.calls[0]![1].body));
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe('rt-1');
    expect(tokens.accessToken).toBe('at-2');
  });

  it('reports no refresh token when the provider omits one', async () => {
    // Google returns one only on first consent. The vault keeps the stored
    // token in that case; reading its absence as revocation would delete a
    // working grant on its first successful renewal.
    const tokens = await refreshTokens(http({ access_token: 'at-2', expires_in: 3600 }), {
      spec: SPEC,
      clientId: 'c',
      clientSecret: 's',
      refreshToken: 'rt-1',
    });
    expect(tokens.refreshToken).toBeUndefined();
  });

  it('calls a revoked grant permanent, because no retry can repair it', async () => {
    const client = http({ error: 'invalid_grant', error_description: 'Token has been expired' }, 400);
    const error = await refreshTokens(client, {
      spec: SPEC,
      clientId: 'c',
      clientSecret: 's',
      refreshToken: 'rt-dead',
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OAuthGrantError);
    expect(error).toMatchObject({ permanent: true, message: 'Token has been expired' });
  });

  it('calls a rate limit and a server fault transient', async () => {
    for (const status of [429, 500, 503]) {
      const error = await refreshTokens(http({ error: 'backend_error' }, status), {
        spec: SPEC,
        clientId: 'c',
        clientSecret: 's',
        refreshToken: 'rt',
      }).catch((caught: unknown) => caught);
      expect((error as OAuthGrantError).permanent, String(status)).toBe(false);
    }
  });

  it('refuses a 200 that carries no access token', async () => {
    const error = await refreshTokens(http({ token_type: 'Bearer' }), {
      spec: SPEC,
      clientId: 'c',
      clientSecret: 's',
      refreshToken: 'rt',
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OAuthGrantError);
  });

  it('reads the error out of a body the status alone would have thrown away', async () => {
    const client = {
      request: vi.fn(async () => ({ status: 400, body: Buffer.from('not json at all') })),
    };
    const error = await refreshTokens(client, {
      spec: SPEC,
      clientId: 'c',
      clientSecret: 's',
      refreshToken: 'rt',
    }).catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/400/);
  });
});
// ─── Providers that are not Google ──────────────────────────────────────────

const TIKTOK: OAuthSpec = {
  ...SPEC,
  authorizeUrl: 'https://www.tiktok.com/v2/auth/authorize/',
  tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
  scopes: ['user.info.basic', 'video.publish'],
  accessType: undefined,
  prompt: undefined,
  clientIdParam: 'client_key',
  scopeSeparator: ',',
};

const INSTAGRAM: OAuthSpec = {
  ...SPEC,
  authorizeUrl: 'https://www.instagram.com/oauth/authorize',
  tokenUrl: 'https://api.instagram.com/oauth/access_token',
  longLivedUrl: 'https://graph.instagram.com/access_token',
  refreshUrl: 'https://graph.instagram.com/refresh_access_token',
  scopes: ['instagram_business_basic', 'instagram_business_content_publish'],
  accessType: undefined,
  prompt: undefined,
  scopeSeparator: ',',
  tokenStyle: 'instagram',
};

const FACEBOOK: OAuthSpec = {
  ...SPEC,
  authorizeUrl: 'https://www.facebook.com/v26.0/dialog/oauth',
  tokenUrl: 'https://graph.facebook.com/v26.0/oauth/access_token',
  scopes: ['pages_show_list', 'pages_manage_posts'],
  accessType: undefined,
  prompt: undefined,
  scopeSeparator: ',',
  tokenStyle: 'facebook',
};

/** Answers each request with the next queued payload, recording the calls. */
function sequence(...payloads: unknown[]) {
  const calls: { url: string; method?: string; body?: string }[] = [];
  return {
    calls,
    request: vi.fn(async (url: string, options: { method?: string; body?: string }) => {
      calls.push({ url, method: options.method, body: options.body });
      return { status: 200, body: Buffer.from(JSON.stringify(payloads.shift() ?? {})) };
    }),
  };
}

describe('TikTok', () => {
  it('says client_key and comma-joins the scopes on the authorize URL', () => {
    const params = new URL(
      authorizeUrl({ spec: TIKTOK, clientId: 'key-1', redirectUri: 'https://lab/cb', state: 's' }),
    ).searchParams;
    expect(params.get('client_key')).toBe('key-1');
    expect(params.get('client_id')).toBeNull();
    expect(params.get('scope')).toBe('user.info.basic,video.publish');
  });

  it('says client_key on the code exchange and on a refresh', async () => {
    const exchange = sequence({ access_token: 'act', refresh_token: 'rft', expires_in: 86400 });
    await exchangeCode(exchange, {
      spec: TIKTOK,
      clientId: 'key-1',
      clientSecret: 'sec',
      redirectUri: 'https://lab/cb',
      code: 'c',
    });
    expect(new URLSearchParams(exchange.calls[0]?.body).get('client_key')).toBe('key-1');

    const refresh = sequence({ access_token: 'act2', expires_in: 86400 });
    await refreshTokens(refresh, {
      spec: TIKTOK,
      clientId: 'key-1',
      clientSecret: 'sec',
      refreshToken: 'rft',
    });
    const form = new URLSearchParams(refresh.calls[0]?.body);
    expect(form.get('client_key')).toBe('key-1');
    expect(form.get('grant_type')).toBe('refresh_token');
  });
});

describe('Instagram', () => {
  it('trades the code for a short token, then at once for a 60-day one', async () => {
    const http = sequence(
      // The code exchange wraps its answer in `data[]`.
      { data: [{ access_token: 'short', user_id: '1789', permissions: 'instagram_business_basic' }] },
      { access_token: 'long', token_type: 'bearer', expires_in: 5_184_000 },
    );
    const tokens = await exchangeCode(http, {
      spec: INSTAGRAM,
      clientId: 'app',
      clientSecret: 'sec',
      redirectUri: 'https://lab/cb',
      // Instagram appends `#_` to the code in the redirect; it is not part of it.
      code: 'thecode#_',
    });

    expect(http.calls[0]?.method).toBe('POST');
    expect(new URLSearchParams(http.calls[0]?.body).get('code')).toBe('thecode');
    const second = new URL(http.calls[1]?.url ?? '');
    expect(second.origin + second.pathname).toBe('https://graph.instagram.com/access_token');
    expect(second.searchParams.get('grant_type')).toBe('ig_exchange_token');
    expect(second.searchParams.get('access_token')).toBe('short');

    expect(tokens.accessToken).toBe('long');
    expect(tokens.refreshToken).toBeUndefined();
    expect(Date.parse(tokens.expiresAt) - Date.now()).toBeGreaterThan(59 * 86_400_000);
    expect(tokens.accountId).toBe('1789');
  });

  it('renews by presenting the long-lived token itself', async () => {
    const http = sequence({ access_token: 'long2', expires_in: 5_184_000 });
    const tokens = await refreshTokens(http, {
      spec: INSTAGRAM,
      clientId: 'app',
      clientSecret: 'sec',
      accessToken: 'long',
    });
    const url = new URL(http.calls[0]?.url ?? '');
    expect(url.pathname).toBe('/refresh_access_token');
    expect(url.searchParams.get('grant_type')).toBe('ig_refresh_token');
    expect(url.searchParams.get('access_token')).toBe('long');
    expect(tokens.accessToken).toBe('long2');
  });
});

describe('Facebook', () => {
  it('trades the code for a user token, then for a long-lived one', async () => {
    const http = sequence(
      { access_token: 'short-user', expires_in: 5000 },
      { access_token: 'long-user', expires_in: 5_184_000 },
    );
    const tokens = await exchangeCode(http, {
      spec: FACEBOOK,
      clientId: 'app',
      clientSecret: 'sec',
      redirectUri: 'https://lab/cb',
      code: 'c',
    });
    const first = new URL(http.calls[0]?.url ?? '');
    expect(first.searchParams.get('code')).toBe('c');
    const second = new URL(http.calls[1]?.url ?? '');
    expect(second.searchParams.get('grant_type')).toBe('fb_exchange_token');
    expect(second.searchParams.get('fb_exchange_token')).toBe('short-user');
    expect(tokens.accessToken).toBe('long-user');
  });

  it('refuses to refresh, because what the nodes hold never expires', async () => {
    await expect(
      refreshTokens(sequence(), { spec: FACEBOOK, clientId: 'a', clientSecret: 'b', accessToken: 't' }),
    ).rejects.toMatchObject({ permanent: true });
  });
});
