import { describe, expect, it, vi } from 'vitest';
import { OAuthService } from './oauth.service.js';
import type { AppConfig } from '../config.js';
import type { CredentialDto } from '@homelab/shared';

/**
 * "Connect another account" against a provider that never calls back.
 *
 * A redirect-URI mismatch is refused on the provider's own page, so the lab
 * hears nothing and the row it created stays "(connecting…)" forever. Pressing
 * the button again used to add "… 2 (connecting…)", then 3 — one abandoned row
 * per attempt, each a copy of the app secret. The pending row is reused
 * instead: there is at most one per provider until it connects.
 */

function row(overrides: Partial<CredentialDto>): CredentialDto {
  return {
    id: 'src',
    name: 'YouTube (Google)',
    type: 'google-youtube',
    status: 'UNTESTED',
    hint: 'aa3c',
    lastUsedAt: null,
    lastTestedAt: null,
    lastTestError: null,
    poolSlots: 1,
    poolLanes: null,
    metadata: {},
    createdAt: '2026-09-12T00:00:00.000Z',
    updatedAt: '2026-09-12T00:00:00.000Z',
    ...overrides,
  } as CredentialDto;
}

function harness(existing: CredentialDto[]) {
  const create = vi.fn(async (input: { name: string }) => row({ id: 'new', name: input.name }));
  const credentials = {
    get: vi.fn(async (id: string) => existing.find((c) => c.id === id) ?? row({ id })),
    resolve: vi.fn(async () => ({ clientId: 'cid', clientSecret: 'sec' })),
    list: vi.fn(async () => existing),
    create,
  };
  const queue = { redis: { set: vi.fn(async () => 'OK') } };
  const service = new OAuthService(
    credentials as never,
    queue as never,
    { BETTER_AUTH_URL: 'http://localhost:3001' } as AppConfig,
  );
  return { service, create };
}

describe('connect another account', () => {
  it('reuses a pending row rather than adding a numbered one', async () => {
    const pending = row({ id: 'pending', name: 'YouTube (Google) (connecting…)' });
    const { service, create } = harness([row({ id: 'src', metadata: { connectedAt: 'x' } }), pending]);

    const result = await service.startAnother('src');

    expect(create).not.toHaveBeenCalled();
    expect(result.credentialId).toBe('pending');
  });

  it('creates the pending row when there is none', async () => {
    const { service, create } = harness([row({ id: 'src', metadata: { connectedAt: 'x' } })]);

    const result = await service.startAnother('src');

    expect(create).toHaveBeenCalledOnce();
    expect(result.credentialId).toBe('new');
  });
});

vi.mock('@homelab/credentials', async (original) => ({
  ...(await original<typeof import('@homelab/credentials')>()),
  exchangeCode: vi.fn(async () => ({ accessToken: 'at', refreshToken: 'rt', scope: 's' })),
}));
vi.mock('./account-identity.js', async (original) => ({
  ...(await original<typeof import('./account-identity.js')>()),
  fetchAccountIdentity: vi.fn(),
}));

import { fetchAccountIdentity, IdentityError } from './account-identity.js';

/**
 * The connect that succeeds at the provider and fails reading the channel —
 * "YouTube Data API v3 … is disabled" — used to leave a connected row named
 * "(connecting…)" with the reason in the server log only.
 */
describe('completing a connection when the account cannot be read', () => {
  function completing(pending: CredentialDto) {
    const stored = { ...pending, metadata: { connectedAt: 'now' } };
    const credentials = {
      get: vi.fn(async () => pending),
      resolve: vi.fn(async () => ({ clientId: 'cid', clientSecret: 'sec' })),
      list: vi.fn(async () => [pending]),
      storeOAuthTokens: vi.fn(async () => stored),
      adoptAccountName: vi.fn(async (c: CredentialDto, m: Record<string, string>) => ({ ...c, name: m['accountName'] })),
      recordIdentityFailure: vi.fn(async (_id: string, message: string) => ({ ...stored, lastTestError: message })),
    };
    const queue = { redis: { getdel: vi.fn(async () => pending.id) } };
    const service = new OAuthService(
      credentials as never,
      queue as never,
      { BETTER_AUTH_URL: 'http://localhost:3001' } as AppConfig,
    );
    return { service, credentials };
  }

  it('keeps the grant, records the reason on the row, and returns it as a warning', async () => {
    vi.mocked(fetchAccountIdentity).mockRejectedValueOnce(
      new IdentityError('The provider refused the token (403): YouTube Data API v3 has not been used', 403),
    );
    const { service, credentials } = completing(row({ id: 'p', name: 'YouTube (Google) (connecting…)' }));

    const result = await service.complete({ code: 'c', state: 's' });

    expect(result.warning).toContain('YouTube Data API v3');
    expect(credentials.recordIdentityFailure).toHaveBeenCalledWith('p', expect.stringContaining('YouTube Data API v3'));
    expect(credentials.adoptAccountName).not.toHaveBeenCalled();
    expect(result.credential.lastTestError).toContain('YouTube Data API v3');
  });

  it('names the row after the account when it can be read', async () => {
    vi.mocked(fetchAccountIdentity).mockResolvedValueOnce({
      metadata: { accountName: 'Anime K Story' },
      summary: 'Connected to Anime K Story',
    });
    const { service, credentials } = completing(row({ id: 'p', name: 'YouTube (Google) (connecting…)' }));

    const result = await service.complete({ code: 'c', state: 's' });

    expect(result.warning).toBeUndefined();
    expect(credentials.adoptAccountName).toHaveBeenCalled();
    expect(result.credential.name).toBe('Anime K Story');
  });
});
