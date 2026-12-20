import type { OAuthSpec } from '@homelab/shared';

/**
 * The OAuth 2.0 authorization-code flow, for credential types that cannot be
 * a pasted key.
 *
 * YouTube, Instagram, Facebook and TikTok issue no long-lived API key at
 * all. The only way to reach them is a redirect, a consent screen, and then —
 * differently for each — a way of keeping the grant alive (`tokenStyle`).
 *
 * **This file performs no I/O of its own.** It is handed something
 * request-shaped, structurally rather than by importing `HttpClient` from the
 * tool SDK — the same reason `CredentialStore` is a structural interface
 * instead of a Prisma import. It keeps `packages/credentials` dependent on
 * nothing but `@homelab/shared`, and it means the guarded client that enforces
 * SSRF, size caps and timeouts is the one actually used, in both the API and
 * the worker.
 */

/** The shape of `HttpClient.request`, without depending on the tool SDK. */
export interface TokenHttp {
  request(
    url: string,
    options: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
      maxResponseBytes?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ status: number; body?: Buffer | undefined }>;
}

export interface OAuthTokenSet {
  accessToken: string;
  /**
   * Absent on a refresh.
   *
   * Google returns a refresh token only on first consent, so a refresh
   * response legitimately omits it and the stored one must be kept. Treating
   * its absence as "the grant is gone" would delete a working credential on
   * its first successful renewal.
   */
  refreshToken?: string;
  /** ISO 8601, computed from the provider's `expires_in`. */
  expiresAt: string;
  /** What was actually granted, which can be narrower than what was asked. */
  scope?: string;
  /**
   * The provider's id for the account that consented, when the token response
   * carries one (Instagram's `user_id`, TikTok's `open_id`).
   */
  accountId?: string;
}

export class OAuthGrantError extends Error {
  constructor(
    message: string,
    /**
     * True when re-trying can never help: the grant was revoked, the user
     * removed the app, or the refresh token was rotated away. The only repair
     * is a person pressing Connect again.
     */
    readonly permanent: boolean,
  ) {
    super(message);
    this.name = 'OAuthGrantError';
  }
}

const TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

/**
 * The URL to send the operator's browser to.
 *
 * `state` is generated and stored by the caller, not here, because verifying
 * it on the way back is the caller's job and a value this function invented
 * would have nowhere to be remembered.
 */
export function authorizeUrl(input: {
  spec: OAuthSpec;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge?: string;
  /** Per-credential extras — a Meta login configuration id, say. */
  params?: Record<string, string>;
}): string {
  const url = new URL(input.spec.authorizeUrl);
  url.searchParams.set(clientIdParam(input.spec), input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', input.spec.scopes.join(input.spec.scopeSeparator ?? ' '));
  url.searchParams.set('state', input.state);
  if (input.spec.accessType) url.searchParams.set('access_type', input.spec.accessType);
  if (input.spec.prompt) url.searchParams.set('prompt', input.spec.prompt);
  for (const [key, value] of Object.entries({ ...input.spec.extraAuthParams, ...input.params })) {
    url.searchParams.set(key, String(value));
  }
  if (input.spec.usesPkce && input.codeChallenge) {
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}

/** Trades the one-time code from the callback for a token set. */
export async function exchangeCode(
  http: TokenHttp,
  input: {
    spec: OAuthSpec;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    code: string;
    codeVerifier?: string;
  },
): Promise<OAuthTokenSet> {
  const { spec } = input;
  // Instagram appends `#_` to the code in its redirect. It is not part of the
  // code, and sending it back is an "invalid authorization code".
  const code = input.code.replace(/#_$/, '');

  if (spec.tokenStyle === 'facebook') {
    // Meta's token endpoint is a GET with the parameters in the query.
    const short = await get(http, withQuery(spec.tokenUrl, {
      client_id: input.clientId,
      client_secret: input.clientSecret,
      redirect_uri: input.redirectUri,
      code,
    }));
    // Traded at once. The short token lasts about an hour; Page tokens read
    // with a *long-lived* user token never expire, which is what makes a
    // Facebook credential something that can be left alone.
    return get(http, withQuery(spec.tokenUrl, {
      grant_type: 'fb_exchange_token',
      client_id: input.clientId,
      client_secret: input.clientSecret,
      fb_exchange_token: short.accessToken,
    }));
  }

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    [clientIdParam(spec)]: input.clientId,
    client_secret: input.clientSecret,
    redirect_uri: input.redirectUri,
  });
  if (input.codeVerifier) form.set('code_verifier', input.codeVerifier);
  const tokens = await post(http, spec.tokenUrl, form);

  if (spec.tokenStyle === 'instagram') {
    if (!spec.longLivedUrl) throw new OAuthGrantError('No long-lived token URL configured', true);
    // A one-hour token with no refresh token behind it. Traded at once for a
    // 60-day token, which can renew itself; left as it is, the credential
    // would be dead by the next scheduled run.
    const long = await get(http, withQuery(spec.longLivedUrl, {
      grant_type: 'ig_exchange_token',
      client_secret: input.clientSecret,
      access_token: tokens.accessToken,
    }));
    return {
      ...long,
      ...(tokens.scope ? { scope: tokens.scope } : {}),
      ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
    };
  }

  return tokens;
}

/**
 * Renews a grant.
 *
 * A refresh-token provider presents its refresh token; Instagram presents the
 * long-lived access token itself, which is why both are accepted. Facebook has
 * nothing to renew — see `tokenStyle`.
 */
export async function refreshTokens(
  http: TokenHttp,
  input: {
    spec: OAuthSpec;
    clientId: string;
    clientSecret: string;
    refreshToken?: string;
    accessToken?: string;
  },
): Promise<OAuthTokenSet> {
  const { spec } = input;

  if (spec.tokenStyle === 'facebook') {
    throw new OAuthGrantError(
      'A Facebook connection is not refreshed — its Page tokens do not expire. Press Connect again to pick up new Pages.',
      true,
    );
  }

  if (spec.tokenStyle === 'instagram') {
    if (!input.accessToken) {
      throw new OAuthGrantError('This Instagram account has no token to renew. Press Connect.', true);
    }
    return get(http, withQuery(spec.refreshUrl ?? spec.tokenUrl, {
      grant_type: 'ig_refresh_token',
      access_token: input.accessToken,
    }));
  }

  if (!input.refreshToken) {
    throw new OAuthGrantError('This account has no refresh token. Press Connect.', true);
  }
  return post(
    http,
    spec.tokenUrl,
    new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: input.refreshToken,
      [clientIdParam(spec)]: input.clientId,
      client_secret: input.clientSecret,
    }),
  );
}

function clientIdParam(spec: OAuthSpec): string {
  return spec.clientIdParam ?? 'client_id';
}

function withQuery(base: string, params: Record<string, string>): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

async function get(http: TokenHttp, url: string): Promise<OAuthTokenSet> {
  const response = await http.request(url, {
    method: 'GET',
    headers: { accept: 'application/json' },
    timeoutMs: TIMEOUT_MS,
    maxResponseBytes: MAX_RESPONSE_BYTES,
  });
  return parse(response);
}

async function post(
  http: TokenHttp,
  tokenUrl: string,
  form: URLSearchParams,
): Promise<OAuthTokenSet> {
  const response = await http.request(tokenUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: form.toString(),
    timeoutMs: TIMEOUT_MS,
    maxResponseBytes: MAX_RESPONSE_BYTES,
  });
  return parse(response);
}

function parse(response: { status: number; body?: Buffer | undefined }): OAuthTokenSet {
  const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    // Parsed before the status is judged, because the OAuth error *code* lives
    // in the body and is the only thing that distinguishes "try again" from
    // "this grant is gone".
  }
  // Instagram's code exchange wraps its answer in a one-element `data` array.
  const first = Array.isArray(payload['data']) ? (payload['data'][0] as unknown) : undefined;
  if (first && typeof first === 'object') payload = { ...payload, ...(first as Record<string, unknown>) };

  if (response.status !== 200) {
    const error = payload['error'];
    // Meta puts an object here — `{ message, type, code }` — where OAuth says a
    // string code.
    const code =
      typeof error === 'string'
        ? error
        : error && typeof error === 'object' && typeof (error as { type?: unknown }).type === 'string'
          ? String((error as { type: string }).type)
          : null;
    const description =
      typeof payload['error_description'] === 'string'
        ? payload['error_description']
        : typeof payload['error_message'] === 'string'
          ? payload['error_message']
          : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
            ? String((error as { message: string }).message)
            : null;

    // `invalid_grant` is the one that matters: the refresh token has been
    // revoked, expired, or rotated away. No number of retries fixes it, and
    // treating it as transient means a workflow retries three times, holds a
    // resource reservation each time, and fails identically.
    const permanent =
      code === 'invalid_grant' ||
      code === 'invalid_client' ||
      code === 'unauthorized_client' ||
      code === 'OAuthException' ||
      (response.status >= 400 && response.status < 500 && response.status !== 429);

    throw new OAuthGrantError(
      description ?? code ?? `Token endpoint answered ${response.status}`,
      permanent,
    );
  }

  const accessToken = payload['access_token'];
  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new OAuthGrantError('Token endpoint returned no access token', false);
  }

  const expiresIn = Number(payload['expires_in'] ?? 3600) || 3600;
  const refreshToken = payload['refresh_token'];
  const scope = payload['scope'] ?? payload['permissions'];
  const accountId = payload['user_id'] ?? payload['open_id'];

  return {
    accessToken,
    ...(typeof refreshToken === 'string' && refreshToken !== '' ? { refreshToken } : {}),
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    ...(typeof scope === 'string' ? { scope } : Array.isArray(scope) ? { scope: scope.join(',') } : {}),
    ...(typeof accountId === 'string' || typeof accountId === 'number'
      ? { accountId: String(accountId) }
      : {}),
  };
}
