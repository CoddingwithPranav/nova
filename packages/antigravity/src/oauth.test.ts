import { describe, expect, test } from 'vitest';
import { AntigravityOAuth, callbackValues, type OAuthDependencies } from './oauth.js';
import { MemoryAccountStore } from './test-store.js';

const STATE = 'signed-state';
const AUTHORIZATION_URL = `https://accounts.google.test/auth?state=${STATE}`;

function deps(overrides: Partial<OAuthDependencies> = {}): OAuthDependencies {
  return {
    authorize: async () => ({ url: AUTHORIZATION_URL, verifier: 'verifier', projectId: '' }),
    exchange: async (code) => ({
      type: 'success',
      refresh: 'oauth-refresh-secret',
      access: `access-${code}`,
      expires: Date.now() + 3_600_000,
      email: 'oauth@example.test',
      projectId: 'project-1',
    }),
    now: Date.now,
    ...overrides,
  };
}

describe('the Google consent flow', () => {
  test('completes a state-bound callback exactly once', async () => {
    const store = new MemoryAccountStore();
    const oauth = new AntigravityOAuth(store, deps());

    const login = await oauth.startLogin();
    expect(login.authorizationUrl).toBe(AUTHORIZATION_URL);
    expect(oauth.status(login.id)?.status).toBe('pending');

    const status = await oauth.completeFromCallbackUrl(
      `http://localhost:51121/oauth-callback?code=code-1&state=${STATE}`,
    );
    expect(status.status).toBe('success');
    expect(oauth.status(login.id)?.status).toBe('success');
    expect(await store.list()).toHaveLength(1);

    await expect(
      oauth.completeFromCallbackUrl(
        `http://localhost:51121/oauth-callback?code=code-2&state=${STATE}`,
      ),
    ).rejects.toThrow(/already completed/);
  });

  test('a pasted callback and a caught redirect are the same path', async () => {
    const store = new MemoryAccountStore();
    const oauth = new AntigravityOAuth(store, deps());
    await oauth.startLogin();

    // What the local 51121 listener hands in, and what a person pastes from
    // the address bar on nova, differ only in how they arrived. Matching on
    // `state` is what lets one method serve both.
    const status = await oauth.completeFromCallbackUrl(
      `https://some.other.host/oauth-callback?code=pasted&state=${STATE}&scope=x`,
    );
    expect(status.status).toBe('success');
  });

  test('refuses a state it never issued', async () => {
    const store = new MemoryAccountStore();
    const oauth = new AntigravityOAuth(
      store,
      deps({ exchange: async () => ({ type: 'failed', error: 'should not run' }) }),
    );
    await oauth.startLogin();

    await expect(
      oauth.completeFromCallbackUrl('http://localhost:51121/oauth-callback?code=x&state=wrong'),
    ).rejects.toThrow(/unknown or expired/);
  });

  test('records a provider refusal as a failed login rather than throwing', async () => {
    const store = new MemoryAccountStore();
    const oauth = new AntigravityOAuth(
      store,
      deps({ exchange: async () => ({ type: 'failed', error: 'access_denied' }) }),
    );

    const login = await oauth.startLogin();
    const status = await oauth.completeFromCallbackUrl(
      `http://localhost:51121/oauth-callback?code=c&state=${STATE}`,
    );

    expect(status).toEqual({ status: 'failed', error: 'access_denied' });
    expect(oauth.status(login.id)).toEqual({ status: 'failed', error: 'access_denied' });
    expect(await store.list()).toHaveLength(0);
  });

  test('a login past its deadline reports why instead of staying pending', async () => {
    const store = new MemoryAccountStore();
    let now = Date.now();
    const oauth = new AntigravityOAuth(store, deps({ now: () => now }));

    const login = await oauth.startLogin();
    now += 11 * 60 * 1000;

    expect(oauth.status(login.id)).toEqual({ status: 'failed', error: 'OAuth login expired' });
  });

  test('an authorization URL with no state is a broken flow, not a silent one', async () => {
    const store = new MemoryAccountStore();
    const oauth = new AntigravityOAuth(
      store,
      deps({
        authorize: async () => ({
          url: 'https://accounts.google.test/auth',
          verifier: 'v',
          projectId: '',
        }),
      }),
    );

    await expect(oauth.startLogin()).rejects.toThrow(/did not contain OAuth state/);
  });
});

describe('reading a callback URL', () => {
  test('takes the code and the state', () => {
    expect(callbackValues('http://x/cb?code=a&state=b')).toEqual({ code: 'a', state: 'b' });
  });

  test('refuses one missing either', () => {
    expect(() => callbackValues('http://x/cb?code=a')).toThrow(/must contain code and state/);
    expect(() => callbackValues('http://x/cb?state=b')).toThrow(/must contain code and state/);
  });

  test('refuses something that is not a URL at all', () => {
    // A person pasting from an address bar can paste anything.
    expect(() => callbackValues('code=a&state=b')).toThrow();
  });
});

describe('a login whose browser is somewhere else', () => {
  test('is forgotten when nothing can be put in front of it', async () => {
    // The gateway route starts a login and then asks the gateway to open a
    // browser. If that fails there is no browser anywhere, and leaving the
    // login pending would have the page poll something nothing can answer
    // until its TTL runs out.
    const oauth = new AntigravityOAuth(new MemoryAccountStore(), deps());
    const login = await oauth.startLogin();
    expect(oauth.status(login.id)?.status).toBe('pending');

    oauth.forget(login.id);
    expect(oauth.status(login.id)).toBeNull();

    // And the state it held is gone with it: a redirect that arrives late
    // has nothing to complete.
    await expect(
      oauth.completeFromCallbackUrl(`http://localhost:51121/oauth-callback?code=c&state=${STATE}`),
    ).rejects.toThrow(/unknown or expired/i);
  });

  test('completes from a URL captured on another machine, by state alone', async () => {
    // The whole reason the gateway route works: the redirect carries no id
    // of ours, so matching on `state` lets it come back from anywhere — a
    // listener in the gateway container included.
    const store = new MemoryAccountStore();
    const oauth = new AntigravityOAuth(store, deps());
    const login = await oauth.startLogin();

    const status = await oauth.completeFromCallbackUrl(
      `http://localhost:51121/oauth-callback?code=from-the-gateway&state=${STATE}`,
    );
    expect(status.status).toBe('success');
    expect(oauth.status(login.id)?.status).toBe('success');
    expect(await store.list()).toHaveLength(1);
  });
});
