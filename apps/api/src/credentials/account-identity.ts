/**
 * Who a connected social account actually is.
 *
 * A credential is named by whoever created it — "Main channel", "test" — and
 * that name says nothing about which channel the provider handed over. With one
 * account per platform that is tolerable; with several, a node's account
 * picker offering three rows called "YouTube" is how a cartoon ends up on the
 * wrong channel. So the moment a connection completes, the provider is asked
 * whose token this is, and the answer is stored beside the credential (never
 * in it — none of it is secret) for the picker and the Performance page.
 *
 * The same call is the credential's Test: the cheapest authenticated read each
 * provider offers, spending no upload or search quota.
 *
 * Facebook is different in kind. One login manages several Pages, and a Page
 * token — not the login's — is what publishes. The Pages and their tokens are
 * read here, once, with the long-lived user token; a Page token obtained that
 * way does not expire, which is why a Facebook credential never refreshes.
 */

export const META_GRAPH_VERSION = 'v26.0';

export interface AccountIdentity {
  /** Non-secret, flat: stored in the credential's metadata. */
  metadata: Record<string, string>;
  /** Secret additions, sealed with the rest (Facebook's Page tokens). */
  secrets?: Record<string, string>;
  /** One line for the Test result and the log. */
  summary: string;
}

export class IdentityError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'IdentityError';
  }
}

type Values = Readonly<Record<string, string>>;

const FETCHERS: Record<string, (values: Values, signal: AbortSignal) => Promise<AccountIdentity>> = {
  async 'google-youtube'(values, signal) {
    const body = await getJson(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
      { authorization: `Bearer ${values['accessToken'] ?? ''}` },
      signal,
    );
    const channel = (body['items'] as Record<string, unknown>[] | undefined)?.[0];
    if (!channel) {
      throw new IdentityError(
        'This Google account has no YouTube channel. Create one, or connect the account that owns it.',
      );
    }
    const snippet = (channel['snippet'] ?? {}) as Record<string, unknown>;
    const stats = (channel['statistics'] ?? {}) as Record<string, unknown>;
    const title = String(snippet['title'] ?? 'YouTube channel');
    return {
      metadata: compact({
        accountId: String(channel['id'] ?? ''),
        accountName: title,
        accountHandle: str(snippet['customUrl']),
        accountAvatarUrl: str(
          ((snippet['thumbnails'] as Record<string, { url?: string }> | undefined)?.['default'])?.url,
        ),
        accountFollowers: str(stats['subscriberCount']),
      }),
      summary: `Connected to ${title}${snippet['customUrl'] ? ` (${String(snippet['customUrl'])})` : ''}`,
    };
  },

  async instagram(values, signal) {
    const url = new URL(`https://graph.instagram.com/${META_GRAPH_VERSION}/me`);
    url.searchParams.set('fields', 'user_id,username,name,profile_picture_url,account_type,followers_count');
    url.searchParams.set('access_token', values['accessToken'] ?? '');
    const me = await getJson(url.toString(), {}, signal);
    const username = str(me['username']);
    if (me['account_type'] && !['BUSINESS', 'MEDIA_CREATOR'].includes(String(me['account_type']))) {
      throw new IdentityError(
        `@${username ?? 'this account'} is a personal account. Switch it to Professional (Creator or Business) in Instagram, then press Connect again.`,
      );
    }
    return {
      metadata: compact({
        // `user_id` is the Instagram professional account id every publish
        // and insights call is addressed to; `id` is app-scoped and is not.
        accountId: str(me['user_id']) ?? str(me['id']) ?? '',
        accountName: str(me['name']) ?? username ?? 'Instagram account',
        accountHandle: username ? `@${username}` : undefined,
        accountAvatarUrl: str(me['profile_picture_url']),
        accountFollowers: str(me['followers_count']),
      }),
      summary: `Connected to @${username ?? 'unknown'}`,
    };
  },

  async 'facebook-pages'(values, signal) {
    const token = values['accessToken'] ?? '';
    const me = await getJson(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/me?fields=id,name&access_token=${encodeURIComponent(token)}`,
      {},
      signal,
    );
    const pagesUrl = new URL(`https://graph.facebook.com/${META_GRAPH_VERSION}/me/accounts`);
    pagesUrl.searchParams.set('fields', 'id,name,access_token,picture{url},followers_count');
    pagesUrl.searchParams.set('limit', '100');
    pagesUrl.searchParams.set('access_token', token);
    const listed = await getJson(pagesUrl.toString(), {}, signal);

    const rows = (listed['data'] as Record<string, unknown>[] | undefined) ?? [];
    const pages = rows
      .filter((row) => typeof row['id'] === 'string' && typeof row['access_token'] === 'string')
      .map((row) => ({
        id: String(row['id']),
        name: String(row['name'] ?? row['id']),
        token: String(row['access_token']),
        picture: str(((row['picture'] as { data?: { url?: string } } | undefined)?.data)?.url),
        followers: str(row['followers_count']),
      }));

    if (pages.length === 0) {
      throw new IdentityError(
        'Facebook granted no Pages. Press Connect again and tick the Pages to publish to — you must be an admin of each.',
      );
    }

    const name = String(me['name'] ?? 'Facebook');
    return {
      metadata: compact({
        accountId: str(me['id']) ?? '',
        accountName: name,
        accountHandle: pages.length === 1 ? pages[0]?.name : `${pages.length} Pages`,
        accountAvatarUrl: pages[0]?.picture,
        // The Page list the node's dropdown reads. Ids and names only.
        pages: JSON.stringify(
          pages.map(({ id, name: pageName, picture, followers }) => compact({ id, name: pageName, picture, followers })),
        ),
      }),
      secrets: { pageTokens: JSON.stringify(Object.fromEntries(pages.map((page) => [page.id, page.token]))) },
      summary: `Connected as ${name} — ${pages.map((page) => page.name).join(', ')}`,
    };
  },

  async tiktok(values, signal) {
    const body = await getJson(
      'https://open.tiktokapis.com/v2/user/info/?fields=open_id,avatar_url,display_name,follower_count',
      { authorization: `Bearer ${values['accessToken'] ?? ''}` },
      signal,
    );
    const error = body['error'] as { code?: string; message?: string } | undefined;
    if (error?.code && error.code !== 'ok') {
      throw new IdentityError(`TikTok refused the token: ${error.message ?? error.code}`);
    }
    const user = ((body['data'] as { user?: Record<string, unknown> } | undefined)?.user ?? {}) as Record<
      string,
      unknown
    >;
    const name = str(user['display_name']) ?? 'TikTok account';
    return {
      metadata: compact({
        accountId: str(user['open_id']) ?? '',
        accountName: name,
        accountAvatarUrl: str(user['avatar_url']),
        accountFollowers: str(user['follower_count']),
      }),
      summary: `Connected to ${name}`,
    };
  },
};

export function hasAccountIdentity(type: string): boolean {
  return type in FETCHERS;
}

export async function fetchAccountIdentity(
  type: string,
  values: Values,
  signal: AbortSignal = AbortSignal.timeout(15_000),
): Promise<AccountIdentity | null> {
  const fetcher = FETCHERS[type];
  return fetcher ? fetcher(values, signal) : null;
}

async function getJson(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A non-JSON error page; the status says enough.
  }
  if (!response.ok) {
    const error = body['error'];
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message: unknown }).message)
        : typeof body['error_description'] === 'string'
          ? body['error_description']
          : `answered ${response.status}`;
    throw new IdentityError(
      response.status === 401 || response.status === 403
        ? `The provider refused the token (${response.status}): ${message}. Press Connect again.`
        : `The provider ${message}`,
      response.status,
    );
  }
  return body;
}

function str(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  return String(value);
}

function compact<T extends Record<string, string | undefined>>(record: T): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}
