import { describe, expect, test } from 'vitest';
import {
  accountFromExchange,
  cooldownMsFrom,
  isUsable,
  selectAccount,
  type AntigravityAccount,
} from './accounts.js';
import { AccountSelectionError } from './errors.js';
import { MemoryAccountStore } from './test-store.js';

function exchange(email: string, refresh: string) {
  return {
    type: 'success' as const,
    refresh,
    access: 'access-secret',
    expires: Date.now() + 3_600_000,
    email,
    projectId: 'project-1',
  };
}

function account(overrides: Partial<AntigravityAccount> = {}): AntigravityAccount {
  return {
    id: 'cred-1',
    email: 'one@example.test',
    label: null,
    enabled: true,
    isDefault: true,
    projectId: 'project-1',
    managedProjectId: null,
    verificationRequired: false,
    verificationUrl: null,
    accountIneligible: false,
    cooldownUntil: null,
    cooldownReason: null,
    addedAt: 0,
    lastUsed: 0,
    ...overrides,
  };
}

describe('reading a connected account', () => {
  test('takes the refresh token and the projects packed with it', () => {
    const result = accountFromExchange(exchange('one@example.test', 'refresh-secret'));
    expect(result.refreshToken).toBe('refresh-secret');
    expect(result.email).toBe('one@example.test');
    expect(result.projectId).toBe('project-1');
  });

  test('refuses an exchange that returned no refresh token', () => {
    expect(() => accountFromExchange(exchange('one@example.test', ''))).toThrow(
      /no refresh token/,
    );
  });
});

describe('the account store', () => {
  test('the first account connected is the default, and the choice can move', async () => {
    const store = new MemoryAccountStore();
    const first = await store.upsert(accountFromExchange(exchange('one@example.test', 'refresh-one')));
    const second = await store.upsert(
      accountFromExchange(exchange('two@example.test', 'refresh-two')),
    );

    expect(first.isDefault).toBe(true);
    expect(second.isDefault).toBe(false);

    await store.patch(second.id, { isDefault: true });
    const listed = await store.list();
    expect(listed.find((row) => row.id === second.id)?.isDefault).toBe(true);
    expect(listed.find((row) => row.id === first.id)?.isDefault).toBe(false);
  });

  test('no listed account carries a secret', async () => {
    const store = new MemoryAccountStore();
    await store.upsert(accountFromExchange(exchange('one@example.test', 'refresh-secret-one')));
    // The real store seals the token in the vault; the shape promised to
    // everything above it simply has nowhere to put one.
    expect(JSON.stringify(await store.list())).not.toContain('refresh-secret');
  });

  test('reconnecting the same email merges rather than adding a second row', async () => {
    const store = new MemoryAccountStore();
    const first = await store.upsert(accountFromExchange(exchange('one@example.test', 'refresh-one')));
    const again = await store.upsert(
      accountFromExchange(exchange('one@example.test', 'refresh-rotated')),
    );

    expect(again.id).toBe(first.id);
    expect(await store.list()).toHaveLength(1);
    expect((await store.secrets(first.id)).refreshToken).toBe('refresh-rotated');
    // The row keeps the day it was first connected.
    expect(again.addedAt).toBe(first.addedAt);
  });

  test('removing is idempotent', async () => {
    const store = new MemoryAccountStore();
    const only = await store.upsert(accountFromExchange(exchange('one@example.test', 'refresh')));
    expect(await store.remove(only.id)).toBe(true);
    expect(await store.remove(only.id)).toBe(false);
  });
});

describe('choosing the account a request runs on', () => {
  test('unnamed means the default', () => {
    const accounts = [account({ id: 'cred-1', isDefault: false }), account({ id: 'cred-2' })];
    expect(selectAccount(accounts).id).toBe('cred-2');
  });

  test('named means exactly that one', () => {
    const accounts = [account({ id: 'cred-1', isDefault: false }), account({ id: 'cred-2' })];
    expect(selectAccount(accounts, 'cred-1').id).toBe('cred-1');
  });

  test.each([
    ['disabled', { enabled: false }, /disabled/],
    ['ineligible', { accountIneligible: true }, /ineligible/],
    ['awaiting verification', { verificationRequired: true }, /requires verification/],
  ])('refuses an account that is %s', (_label, overrides, message) => {
    expect(() => selectAccount([account(overrides)], 'cred-1')).toThrow(message as RegExp);
  });

  test('says which kind of nothing it found', () => {
    expect(() => selectAccount([], 'cred-9')).toThrow(/Account not found/);
    expect(() => selectAccount([])).toThrow(/No default Antigravity account/);
    expect(() => selectAccount([])).toThrow(AccountSelectionError);
  });

  test('a cooling account is still selectable — the cooldown is the transport\'s to enforce', () => {
    // Deliberate: the page must be able to open a conversation pinned to an
    // account that happens to be cooling, and see why it cannot send yet.
    const cooling = account({ cooldownUntil: Date.now() + 30_000 });
    expect(selectAccount([cooling], 'cred-1').id).toBe('cred-1');
    expect(isUsable(cooling)).toBe(false);
  });
});

describe('how long to wait after a Retry-After', () => {
  test('reads seconds', () => {
    expect(cooldownMsFrom('30')).toBe(30_000);
  });

  test('reads an HTTP date', () => {
    const when = new Date(Date.now() + 45_000).toUTCString();
    expect(cooldownMsFrom(when)).toBeGreaterThan(40_000);
  });

  test('never returns less than a second, however small the header', () => {
    expect(cooldownMsFrom('0')).toBe(1000);
    expect(cooldownMsFrom(new Date(Date.now() - 60_000).toUTCString())).toBe(1000);
  });

  test('an absent or unreadable header is still the provider saying "not yet"', () => {
    expect(cooldownMsFrom(null)).toBe(60_000);
    expect(cooldownMsFrom(undefined)).toBe(60_000);
    expect(cooldownMsFrom('soon')).toBe(60_000);
  });
});
