import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadKeyring, type Keyring } from './keyring.js';
import type { TokenHttp } from './oauth.js';
import {
  CredentialFieldsMissingError,
  CredentialNotFoundError,
  CredentialRefreshError,
  CredentialTypeMismatchError,
  CredentialVault,
  type CredentialRow,
  type CredentialStore,
} from './vault.js';

/**
 * An in-memory stand-in for the `credential` table.
 *
 * A fake rather than a real database because every property worth asserting
 * here — what is sealed, what is returned, what a partial update preserves —
 * is about this code, not about Postgres.
 */
function fakeStore(): CredentialStore & { rows: Map<string, CredentialRow> } {
  const rows = new Map<string, CredentialRow>();
  const matches = (row: CredentialRow, where: Record<string, unknown> | undefined): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([key, value]) => {
      const actual = (row as unknown as Record<string, unknown>)[key];
      if (value !== null && typeof value === 'object' && 'not' in (value as object)) {
        return actual !== (value as { not: unknown }).not;
      }
      return actual === value;
    });
  };

  return {
    rows,
    credential: {
      findMany: (args) =>
        Promise.resolve(
          [...rows.values()].filter((row) =>
            matches(row, (args as { where?: Record<string, unknown> } | undefined)?.where),
          ),
        ),
      findUnique: (args) =>
        Promise.resolve(rows.get((args as { where: { id: string } }).where.id) ?? null),
      create: (args) => {
        const data = (args as { data: Record<string, unknown> }).data;
        const row = {
          description: null,
          metadata: null,
          status: 'UNTESTED',
          lastTestedAt: null,
          lastTestError: null,
          lastUsedAt: null,
          rotatedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        } as unknown as CredentialRow;
        rows.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args) => {
        const { where, data } = args as {
          where: { id: string };
          data: Record<string, unknown>;
        };
        const existing = rows.get(where.id);
        if (!existing) throw new Error('no row');
        const next = { ...existing, ...data, updatedAt: new Date() } as CredentialRow;
        rows.set(where.id, next);
        return Promise.resolve(next);
      },
      delete: (args) => {
        const { where } = args as { where: { id: string } };
        const existing = rows.get(where.id);
        if (!existing) throw new Error('no row');
        rows.delete(where.id);
        return Promise.resolve(existing);
      },
    },
  };
}

const KEY_A = `v1:${randomBytes(32).toString('base64')}`;
const KEY_B = `v2:${randomBytes(32).toString('base64')}`;

const SMTP_VALUES = {
  host: 'smtp.example.com',
  port: '465',
  security: 'tls',
  user: 'operator',
  password: 'app-password-not-the-real-one',
  from: 'lab@example.com',
};

let store: ReturnType<typeof fakeStore>;
let keyring: Keyring;
let vault: CredentialVault;

beforeEach(() => {
  store = fakeStore();
  keyring = loadKeyring({ CREDENTIAL_MASTER_KEYS: KEY_A } as NodeJS.ProcessEnv);
  vault = new CredentialVault(store, keyring);
});

describe('create', () => {
  it('seals the secret fields and stores the rest in the clear', async () => {
    const dto = await vault.create({ name: 'Home mailbox', type: 'smtp', values: SMTP_VALUES });

    expect(dto.secretFields).toEqual(['password']);
    expect(dto.metadata).toEqual({
      host: 'smtp.example.com',
      port: '465',
      security: 'tls',
      user: 'operator',
      from: 'lab@example.com',
    });

    const row = store.rows.get(dto.id)!;
    expect(Buffer.from(row.ciphertext).toString('utf8')).not.toContain('app-password');
    expect(JSON.stringify(row.metadata)).not.toContain('app-password');
  });

  it('rejects a type nobody declared', async () => {
    await expect(
      vault.create({ name: 'x', type: 'not-a-provider', values: {} }),
    ).rejects.toThrow(/Unknown credential type/);
  });

  it('rejects a missing required field by name', async () => {
    await expect(
      vault.create({ name: 'Groq', type: 'groq', values: { apiKey: '   ' } }),
    ).rejects.toThrow(CredentialFieldsMissingError);
  });

  it('drops a field the type does not declare rather than storing it', async () => {
    // A secret arriving under an unexpected name would be stored and never
    // read, which is strictly worse than refusing to keep it.
    const dto = await vault.create({
      name: 'Groq',
      type: 'groq',
      values: { apiKey: 'gsk_real', sneakySecret: 'should-not-persist' },
    });
    expect(JSON.stringify(store.rows.get(dto.id)!.metadata)).not.toContain('sneaky');
    expect(await vault.resolve(dto.id)).toEqual({ apiKey: 'gsk_real' });
  });

});

describe('the DTO never carries the secret', () => {
  it('omits every envelope column and the plaintext', async () => {
    const dto = await vault.create({ name: 'Home mailbox', type: 'smtp', values: SMTP_VALUES });
    const serialised = JSON.stringify(dto);

    expect(serialised).not.toContain('app-password-not-the-real-one');
    for (const column of ['ciphertext', 'iv', 'authTag', 'keyId']) {
      expect(serialised).not.toContain(column);
    }
  });

  it('carries a hint that identifies the key without revealing it', async () => {
    const dto = await vault.create({ name: 'Groq', type: 'groq', values: { apiKey: 'gsk_abc' } });
    expect(dto.hint).toHaveLength(8);
    expect('gsk_abc').not.toContain(dto.hint);
  });

  it('holds for list as well as create', async () => {
    await vault.create({ name: 'Home mailbox', type: 'smtp', values: SMTP_VALUES });
    expect(JSON.stringify(await vault.list())).not.toContain('app-password-not-the-real-one');
  });
});

describe('resolve', () => {
  it('hands the tool one object of secret and non-secret fields together', async () => {
    const dto = await vault.create({ name: 'Home mailbox', type: 'smtp', values: SMTP_VALUES });
    expect(await vault.resolve(dto.id, 'smtp')).toEqual(SMTP_VALUES);
  });

  it('refuses a credential of the wrong type', async () => {
    // The node asked for Groq and was pointed at an SMTP mailbox: sending the
    // mailbox password to Groq is exactly what this prevents.
    const dto = await vault.create({ name: 'Home mailbox', type: 'smtp', values: SMTP_VALUES });
    await expect(vault.resolve(dto.id, 'groq')).rejects.toThrow(CredentialTypeMismatchError);
  });

  it('explains a credential that was deleted after the workflow was saved', async () => {
    await expect(vault.resolve('deadbeefdeadbeefdeadbeef')).rejects.toThrow(
      CredentialNotFoundError,
    );
    await expect(vault.resolve('deadbeefdeadbeefdeadbeef')).rejects.toThrow(/may have been deleted/);
  });

  it('records that the credential was used', async () => {
    const dto = await vault.create({ name: 'Groq', type: 'groq', values: { apiKey: 'gsk_a' } });
    await vault.resolve(dto.id);
    await Promise.resolve();
    expect(store.rows.get(dto.id)!.lastUsedAt).not.toBeNull();
  });

  it('returns a frozen object, so a tool cannot mutate the cached secret', async () => {
    const dto = await vault.create({ name: 'Groq', type: 'groq', values: { apiKey: 'gsk_a' } });
    expect(Object.isFrozen(await vault.resolve(dto.id))).toBe(true);
  });
});

describe('update', () => {
  it('changes a non-secret field without the password being retyped', async () => {
    // The single most common reason a settings form gets abandoned.
    const dto = await vault.create({ name: 'Home mailbox', type: 'smtp', values: SMTP_VALUES });
    const updated = await vault.update(dto.id, { values: { port: '587', security: 'starttls' } });

    expect(updated.metadata['port']).toBe('587');
    expect(await vault.resolve(dto.id)).toMatchObject({
      port: '587',
      password: 'app-password-not-the-real-one',
    });
  });

  it('replaces a secret when one is supplied', async () => {
    const dto = await vault.create({ name: 'Groq', type: 'groq', values: { apiKey: 'gsk_old' } });
    const before = dto.hint;
    const updated = await vault.update(dto.id, { values: { apiKey: 'gsk_new' } });

    expect(updated.hint).not.toBe(before);
    expect(await vault.resolve(dto.id)).toEqual({ apiKey: 'gsk_new' });
  });

  it('resets the tested status when the material changes', async () => {
    const dto = await vault.create({ name: 'Groq', type: 'groq', values: { apiKey: 'gsk_old' } });
    await vault.recordTest(dto.id, { ok: true, message: 'fine' });
    expect((await vault.get(dto.id)).status).toBe('OK');

    // What the last test proved is no longer true of what is now stored.
    const updated = await vault.update(dto.id, { values: { apiKey: 'gsk_new' } });
    expect(updated.status).toBe('UNTESTED');
    expect(updated.lastTestError).toBeNull();
  });

  it('renames without touching the secret', async () => {
    const dto = await vault.create({ name: 'Groq', type: 'groq', values: { apiKey: 'gsk_a' } });
    const updated = await vault.update(dto.id, { name: 'Groq (personal)' });

    expect(updated.name).toBe('Groq (personal)');
    expect(updated.hint).toBe(dto.hint);
    expect(await vault.resolve(dto.id)).toEqual({ apiKey: 'gsk_a' });
  });
});

describe('rotate', () => {
  it('re-seals every row under the new active key', async () => {
    const dto = await vault.create({ name: 'Groq', type: 'groq', values: { apiKey: 'gsk_a' } });
    expect(store.rows.get(dto.id)!.keyId).toBe('v1');

    const rotating = new CredentialVault(
      store,
      loadKeyring({ CREDENTIAL_MASTER_KEYS: `${KEY_B},${KEY_A}` } as NodeJS.ProcessEnv),
    );
    expect(await rotating.rotate()).toEqual({ rotated: 1, remaining: 0 });

    expect(store.rows.get(dto.id)!.keyId).toBe('v2');
    expect(await rotating.resolve(dto.id)).toEqual({ apiKey: 'gsk_a' });
  });

  it('is safe to run again and does nothing the second time', async () => {
    await vault.create({ name: 'Groq', type: 'groq', values: { apiKey: 'gsk_a' } });
    const rotating = new CredentialVault(
      store,
      loadKeyring({ CREDENTIAL_MASTER_KEYS: `${KEY_B},${KEY_A}` } as NodeJS.ProcessEnv),
    );

    await rotating.rotate();
    expect(await rotating.rotate()).toEqual({ rotated: 0, remaining: 0 });
  });

  it('leaves an un-rotated row readable, so an interrupted pass is not a crisis', async () => {
    const dto = await vault.create({ name: 'Groq', type: 'groq', values: { apiKey: 'gsk_a' } });
    const rotating = new CredentialVault(
      store,
      loadKeyring({ CREDENTIAL_MASTER_KEYS: `${KEY_B},${KEY_A}` } as NodeJS.ProcessEnv),
    );
    // Row still sealed under v1, active key is v2 — the mid-rotation state.
    expect(await rotating.resolve(dto.id)).toEqual({ apiKey: 'gsk_a' });
  });
});

describe('remove', () => {
  it('deletes a credential and then reports it gone', async () => {
    const dto = await vault.create({ name: 'Groq', type: 'groq', values: { apiKey: 'gsk_a' } });
    await vault.remove(dto.id);
    await expect(vault.get(dto.id)).rejects.toThrow(CredentialNotFoundError);
  });

  it('refuses to delete something that is not there', async () => {
    await expect(vault.remove('deadbeefdeadbeefdeadbeef')).rejects.toThrow(
      CredentialNotFoundError,
    );
  });
});

describe('OAuth credentials', () => {
  const YOUTUBE = {
    clientId: 'client-123',
    clientSecret: 'secret-456',
    accessToken: 'at-old',
    refreshToken: 'rt-1',
  };

  function tokenHttp(payload: unknown, status = 200) {
    return {
      request: vi.fn(async () => ({ status, body: Buffer.from(JSON.stringify(payload)) })),
    };
  }

  async function connected(http?: TokenHttp) {
    const vaultWithHttp = new CredentialVault(store, keyring, http ? { http } : {});
    const dto = await vaultWithHttp.create({
      name: 'Main channel',
      type: 'google-youtube',
      values: YOUTUBE,
    });
    return { vault: vaultWithHttp, id: dto.id };
  }

  it('seals the tokens and never returns them in a DTO', async () => {
    const { vault: v, id } = await connected();
    const dto = await v.get(id);

    expect(dto.secretFields).toEqual(
      expect.arrayContaining(['clientSecret', 'accessToken', 'refreshToken']),
    );
    expect(JSON.stringify(dto)).not.toContain('rt-1');
    expect(JSON.stringify(dto)).not.toContain('at-old');
  });

  it('refreshes an expired token on read, invisibly to the caller', async () => {
    // The property the whole mechanism exists for: a node asks for a
    // credential and receives one that works, exactly as it does for an API
    // key, without knowing OAuth exists.
    const http = tokenHttp({ access_token: 'at-new', expires_in: 3600 });
    const { vault: v, id } = await connected(http);

    const resolved = await v.resolve(id, 'google-youtube');

    expect(http.request).toHaveBeenCalledTimes(1);
    expect(resolved['accessToken']).toBe('at-new');
    // The provider omitted a refresh token, so the stored one is kept rather
    // than read as a revocation.
    expect(resolved['refreshToken']).toBe('rt-1');
  });

  it('persists the refreshed token, so the next read costs nothing', async () => {
    const http = tokenHttp({ access_token: 'at-new', expires_in: 3600 });
    const { vault: v, id } = await connected(http);

    await v.resolve(id);
    await v.resolve(id);

    expect(http.request).toHaveBeenCalledTimes(1);
  });

  it('refreshes early, rather than handing out a token about to expire', async () => {
    // A token that passes the check here and is rejected mid-upload a moment
    // later is the failure the skew window prevents.
    const http = tokenHttp({ access_token: 'at-new', expires_in: 60 });
    const { vault: v, id } = await connected(http);

    await v.resolve(id);
    await v.resolve(id);

    // 60s is inside the 120s skew, so the second read renews again.
    expect(http.request).toHaveBeenCalledTimes(2);
  });

  it('keeps a new refresh token when the provider rotates one', async () => {
    const http = tokenHttp({ access_token: 'at-new', refresh_token: 'rt-2', expires_in: 3600 });
    const { vault: v, id } = await connected(http);

    expect((await v.resolve(id))['refreshToken']).toBe('rt-2');
  });

  it('reports a revoked grant as permanent, naming the repair', async () => {
    const http = tokenHttp({ error: 'invalid_grant' }, 400);
    const { vault: v, id } = await connected(http);

    const error = await v.resolve(id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CredentialRefreshError);
    expect(error).toMatchObject({ permanent: true });
  });

  it('reports a token endpoint outage as transient', async () => {
    const http = tokenHttp({ error: 'backend_error' }, 503);
    const { vault: v, id } = await connected(http);

    const error = await v.resolve(id).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ permanent: false });
  });

  it('refuses a credential that was connected without offline access', async () => {
    const http = tokenHttp({ access_token: 'x', expires_in: 3600 });
    const v = new CredentialVault(store, keyring, { http });
    const dto = await v.create({
      name: 'No refresh',
      type: 'google-youtube',
      values: { clientId: 'c', clientSecret: 's', accessToken: 'at' },
    });

    const error = await v.resolve(dto.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CredentialRefreshError);
    expect(error).toMatchObject({ permanent: true });
    expect(http.request).not.toHaveBeenCalled();
  });

  it('opens a never-connected credential without renewing, so Connect can read its app id', async () => {
    // The OAuth start reads the client id through `resolve`. Renewing there
    // meant a fresh credential — app id and secret, no tokens yet — failed with
    // "no refresh token" before the consent screen was ever shown.
    const http = tokenHttp({ access_token: 'x', expires_in: 3600 });
    const v = new CredentialVault(store, keyring, { http });
    const dto = await v.create({
      name: 'Fresh',
      type: 'google-youtube',
      values: { clientId: 'c', clientSecret: 's' },
    });

    const values = await v.resolve(dto.id, 'google-youtube', { renew: false });
    expect(values['clientId']).toBe('c');
    expect(http.request).not.toHaveBeenCalled();
  });

  it('leaves key-shaped credentials completely alone', async () => {
    // Every `auth: 'fields'` type predates OAuth and must behave identically.
    const http = tokenHttp({ access_token: 'x', expires_in: 3600 });
    const v = new CredentialVault(store, keyring, { http });
    const dto = await v.create({ name: 'Mail', type: 'smtp', values: SMTP_VALUES });

    expect(await v.resolve(dto.id)).toMatchObject({ password: SMTP_VALUES.password });
    expect(http.request).not.toHaveBeenCalled();
  });

  it('hands back stored tokens unchanged when no client was injected', async () => {
    // The rotation script and the tests build a vault with no HTTP client. It
    // must still read every credential, including OAuth ones.
    const { vault: v, id } = await connected();
    expect((await v.resolve(id))['accessToken']).toBe('at-old');
  });

  it('marks a credential OK once the consent screen has been completed', async () => {
    const { vault: v, id } = await connected();
    const dto = await v.storeOAuthTokens(id, {
      accessToken: 'at-fresh',
      refreshToken: 'rt-fresh',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      scope: 'https://www.googleapis.com/auth/youtube.upload',
    });

    // A completed consent screen is live proof the grant works, which is more
    // than the usual probe establishes.
    expect(dto.status).toBe('OK');
    expect(dto.metadata['scope']).toContain('youtube.upload');
    expect(JSON.stringify(dto)).not.toContain('rt-fresh');
  });
});

describe('OAuth credentials that are not Google', () => {
  function tokenHttp(payload: unknown) {
    return {
      request: vi.fn(async () => ({ status: 200, body: Buffer.from(JSON.stringify(payload)) })),
    };
  }

  it('renews an Instagram token a week before it lapses, by presenting itself', async () => {
    const http = tokenHttp({ access_token: 'ig-long-2', expires_in: 5_184_000 });
    const v = new CredentialVault(store, keyring, { http });
    const { id } = await v.create({
      name: 'studio.ig',
      type: 'instagram',
      values: { clientId: 'app', clientSecret: 'sec', accessToken: 'ig-long-1' },
    });
    // Five days left: inside the seven-day window, so it renews now.
    await v.storeOAuthTokens(id, {
      accessToken: 'ig-long-1',
      expiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    });

    const resolved = await v.resolve(id, 'instagram');

    expect(resolved['accessToken']).toBe('ig-long-2');
    const url = new URL(String((http.request.mock.calls[0] as unknown[])[0]));
    expect(url.searchParams.get('access_token')).toBe('ig-long-1');
  });

  it('leaves a fresh Instagram token alone', async () => {
    const http = tokenHttp({});
    const v = new CredentialVault(store, keyring, { http });
    const { id } = await v.create({
      name: 'fresh.ig',
      type: 'instagram',
      values: { clientId: 'app', clientSecret: 'sec' },
    });
    await v.storeOAuthTokens(id, {
      accessToken: 'ig-long-1',
      expiresAt: new Date(Date.now() + 50 * 86_400_000).toISOString(),
    });

    await v.resolve(id);
    expect(http.request).not.toHaveBeenCalled();
  });

  it('never refreshes a Facebook credential, and hands out its Page tokens', async () => {
    const http = tokenHttp({});
    const v = new CredentialVault(store, keyring, { http });
    const { id } = await v.create({
      name: 'My pages',
      type: 'facebook-pages',
      values: { clientId: 'app', clientSecret: 'sec' },
    });
    await v.storeOAuthTokens(
      id,
      // Long past: the user token has expired, and it does not matter.
      { accessToken: 'user', expiresAt: new Date(Date.now() - 86_400_000).toISOString() },
      {
        secrets: { pageTokens: JSON.stringify({ '123': 'page-token' }) },
        metadata: { pages: JSON.stringify([{ id: '123', name: 'Cartoon Page' }]) },
      },
    );

    const resolved = await v.resolve(id, 'facebook-pages');

    expect(http.request).not.toHaveBeenCalled();
    expect(JSON.parse(resolved['pageTokens'] ?? '{}')).toEqual({ '123': 'page-token' });
    const dto = await v.get(id);
    expect(JSON.stringify(dto)).not.toContain('page-token');
  });
});

