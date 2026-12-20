import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchAccountIdentity, IdentityError } from './account-identity.js';

function answer(...bodies: unknown[]) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify(bodies.shift() ?? {}), { status: 200 });
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('fetchAccountIdentity', () => {
  it('names a YouTube channel by its title and handle', async () => {
    answer({
      items: [
        {
          id: 'UC123',
          snippet: { title: 'Toon Lab', customUrl: '@toonlab', thumbnails: { default: { url: 'https://yt/a.jpg' } } },
          statistics: { subscriberCount: '1200' },
        },
      ],
    });
    const identity = await fetchAccountIdentity('google-youtube', { accessToken: 't' });
    expect(identity?.metadata).toMatchObject({
      accountId: 'UC123',
      accountName: 'Toon Lab',
      accountHandle: '@toonlab',
      accountFollowers: '1200',
    });
  });

  it('refuses a Google account with no channel, with the fix', async () => {
    answer({ items: [] });
    await expect(fetchAccountIdentity('google-youtube', { accessToken: 't' })).rejects.toBeInstanceOf(
      IdentityError,
    );
  });

  it('addresses Instagram by user_id, the id publishing uses', async () => {
    answer({ id: 'app-scoped', user_id: '17841400000', username: 'toonlab', account_type: 'MEDIA_CREATOR' });
    const identity = await fetchAccountIdentity('instagram', { accessToken: 't' });
    expect(identity?.metadata['accountId']).toBe('17841400000');
    expect(identity?.metadata['accountHandle']).toBe('@toonlab');
  });

  it('refuses a personal Instagram account, which cannot publish through the API', async () => {
    answer({ user_id: '1', username: 'me', account_type: 'PERSONAL' });
    await expect(fetchAccountIdentity('instagram', { accessToken: 't' })).rejects.toThrow(/Professional/);
  });

  it('reads every Facebook Page, keeping the tokens out of the metadata', async () => {
    answer(
      { id: '99', name: 'Pranav' },
      {
        data: [
          { id: '111', name: 'Toon Lab', access_token: 'page-a' },
          { id: '222', name: 'Song Lab', access_token: 'page-b' },
        ],
      },
    );
    const identity = await fetchAccountIdentity('facebook-pages', { accessToken: 'user' });

    expect(JSON.parse(identity?.metadata['pages'] ?? '[]')).toEqual([
      { id: '111', name: 'Toon Lab' },
      { id: '222', name: 'Song Lab' },
    ]);
    expect(JSON.stringify(identity?.metadata)).not.toContain('page-a');
    expect(JSON.parse(identity?.secrets?.['pageTokens'] ?? '{}')).toEqual({ '111': 'page-a', '222': 'page-b' });
  });

  it('refuses a Facebook login that granted no Pages', async () => {
    answer({ id: '99', name: 'Pranav' }, { data: [] });
    await expect(fetchAccountIdentity('facebook-pages', { accessToken: 'user' })).rejects.toThrow(/no Pages/);
  });

  it('reads a TikTok display name', async () => {
    answer({ data: { user: { open_id: 'oid', display_name: 'toon.lab' } }, error: { code: 'ok' } });
    const identity = await fetchAccountIdentity('tiktok', { accessToken: 't' });
    expect(identity?.metadata).toMatchObject({ accountId: 'oid', accountName: 'toon.lab' });
  });
});
