import { describe, expect, it, vi } from 'vitest';
import { anyAccountUsable, coolingUntil, poolMembersFrom, recordAccountCooldown, type PoolMemberRow } from './account-cooldown.js';
import { laneSlotsFor } from '@homelab/shared';
import { decideFailure } from './failure-decision.js';
import { FailureCode, ToolTransientError } from '@homelab/tool-sdk';

/**
 * Benching a rate-limited account on its own row, so admission stops handing
 * it out (ADR 0032, amended). The whole point is what the *next* attempt
 * lands on: another account when there is one, and a parked job when there
 * is not — never the account that is still counting down.
 */

describe('coolingUntil', () => {
  it('reads the epoch string, and treats anything else as not cooling', () => {
    expect(coolingUntil({ cooldownUntil: '1789730000000' })).toBe(1789730000000);
    expect(coolingUntil({ cooldownUntil: 1789730000000 })).toBe(1789730000000);
    expect(coolingUntil({ cooldownUntil: '' })).toBe(0);
    expect(coolingUntil({ cooldownUntil: 'soon' })).toBe(0);
    expect(coolingUntil({})).toBe(0);
    expect(coolingUntil(null)).toBe(0);
    // A mangled row must fail towards the account being usable, not silently benched forever.
    expect(coolingUntil(['nonsense'] as never)).toBe(0);
  });
});

function fakePrisma(rows: Array<{ id: string; metadata: Record<string, unknown> }>) {
  const updates: Array<{ id: string; metadata: Record<string, unknown> }> = [];
  return {
    updates,
    client: {
      credential: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => rows.find((row) => row.id === where.id) ?? null),
        findMany: vi.fn(async () => rows),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: { metadata: Record<string, unknown> } }) => {
          updates.push({ id: where.id, metadata: data.metadata });
          return {};
        }),
      },
    },
  };
}

describe('recordAccountCooldown', () => {
  it('writes the cooldown and its reason, keeping the rest of the metadata', async () => {
    const prisma = fakePrisma([{ id: 'acct', metadata: { email: 'a@b.c', enabled: 'true' } }]);
    await recordAccountCooldown(prisma.client as never, 'acct', 1789730000000);
    expect(prisma.updates[0]!.metadata).toEqual({ email: 'a@b.c', enabled: 'true', cooldownUntil: '1789730000000', cooldownReason: 'rate-limit' });
  });

  it('never shortens a cooldown already in force, and does nothing for a row that is gone', async () => {
    const prisma = fakePrisma([{ id: 'acct', metadata: { cooldownUntil: '1789730000000' } }]);
    await recordAccountCooldown(prisma.client as never, 'acct', 1789720000000);
    expect(prisma.updates).toHaveLength(0);
    await recordAccountCooldown(prisma.client as never, 'missing', 1789730000000);
    expect(prisma.updates).toHaveLength(0);
  });
});

describe('anyAccountUsable', () => {
  const now = 1789730000000;

  it('is true while one pooled account is out of its cooldown', async () => {
    const prisma = fakePrisma([
      { id: 'a', metadata: { cooldownUntil: String(now + 60_000) } },
      { id: 'b', metadata: {} },
    ]);
    expect(await anyAccountUsable(prisma.client as never, 'antigravity', now)).toBe(true);
  });

  it('is false when every pooled account is still counting down', async () => {
    const prisma = fakePrisma([
      { id: 'a', metadata: { cooldownUntil: String(now + 60_000) } },
      { id: 'b', metadata: { cooldownUntil: String(now + 5_000) } },
    ]);
    expect(await anyAccountUsable(prisma.client as never, 'antigravity', now)).toBe(false);
    // A cooldown that has passed is not a cooldown.
    const past = fakePrisma([{ id: 'a', metadata: { cooldownUntil: String(now - 1) } }]);
    expect(await anyAccountUsable(past.client as never, 'antigravity', now)).toBe(true);
  });
});

describe('which pools bench a credential', () => {
  it('is Antigravity, where the row is the account — and not the gateway, whose row fronts many', async () => {
    const { ACCOUNT_POOLS } = await import('./account-cooldown.js');
    expect(ACCOUNT_POOLS).toContain('antigravity');
    // The gateway credential fronts every provider account behind it and
    // walks between them itself; benching the row would stop work that is fine.
    expect(ACCOUNT_POOLS).not.toContain('api-wrapper');
  });
});

describe('a rate limit parks only when there is nowhere else to go', () => {
  const rateLimited = new ToolTransientError('cooling down', undefined, { code: FailureCode.RATE_LIMITED, retryAfterMs: 60_000 });
  const base = {
    error: rateLimited,
    cancelled: false,
    attemptsBefore: 0,
    idempotent: true,
    retry: { attempts: 3, backoffMs: 20_000 },
    parkedSince: null,
    outageMaxMs: 6 * 60 * 60_000,
    now: 1789730000000,
    jitter: () => 0,
  };

  it('retries onto another account while one is free', () => {
    const verdict = decideFailure({ ...base, everyAccountCooling: false });
    expect(verdict.kind).toBe('retry');
  });

  it('parks — attempt given back — when every account is cooling', () => {
    const verdict = decideFailure({ ...base, everyAccountCooling: true });
    expect(verdict.kind).toBe('park');
    if (verdict.kind === 'park') {
      expect(verdict.errorCode).toBe(FailureCode.RATE_LIMITED);
      // The provider's own wait beats the ladder's first rung.
      expect(verdict.delayMs).toBeGreaterThanOrEqual(60_000);
    }
  });

  it('waits out a spent quota past six hours — a weekly bucket is a wait with a known end', () => {
    const verdict = decideFailure({ ...base, everyAccountCooling: true, parkedSince: new Date(base.now - 7 * 60 * 60_000) });
    expect(verdict.kind).toBe('park');
  });

  it('stops parking after a week, when something else must be wrong', () => {
    const verdict = decideFailure({ ...base, everyAccountCooling: true, parkedSince: new Date(base.now - 8 * 24 * 60 * 60_000) });
    expect(verdict.kind).toBe('retry');
  });

  it('leaves every other failure exactly as it was', () => {
    const refused = new ToolTransientError('nope', undefined, { code: FailureCode.CONTENT_REFUSED });
    expect(decideFailure({ ...base, error: refused, everyAccountCooling: true }).kind).toBe('retry');
  });
});

describe('poolMembersFrom', () => {
  const now = 1789730000000;
  const lanes = new Map<string, ReadonlySet<string | null>>([['antigravity', new Set([null])]]);
  const row = (id: string, metadata: Record<string, unknown> = {}) =>
    ({ id, type: 'antigravity', poolSlots: 1, poolLanes: null, metadata }) as unknown as PoolMemberRow;

  it('offers every account that is not cooling and not benched', () => {
    const members = poolMembersFrom([row('a'), row('b')], lanes, laneSlotsFor, now);
    expect(members.get('antigravity')).toEqual([
      { credentialId: 'a', slots: 1 },
      { credentialId: 'b', slots: 1 },
    ]);
  });

  it('drops the account the provider is making us wait on, and keeps the other', () => {
    const members = poolMembersFrom([row('a', { cooldownUntil: String(now + 60_000) }), row('b')], lanes, laneSlotsFor, now);
    // This is the switch: the retry of a rate-limited job is admitted onto b.
    expect(members.get('antigravity')).toEqual([{ credentialId: 'b', slots: 1 }]);
  });

  it('offers nobody when every account is cooling, so the job waits rather than repeating the failure', () => {
    const members = poolMembersFrom(
      [row('a', { cooldownUntil: String(now + 60_000) }), row('b', { cooldownUntil: String(now + 1) })],
      lanes,
      laneSlotsFor,
      now,
    );
    expect(members.get('antigravity')).toEqual([]);
  });

  it('still honours the operator\'s own switch', () => {
    const benched = { ...row('a'), poolSlots: 0 };
    expect(poolMembersFrom([benched, row('b')], lanes, laneSlotsFor, now).get('antigravity')).toEqual([{ credentialId: 'b', slots: 1 }]);
  });

  it('puts an account that was just benched behind one that was not', () => {
    // The nine-hour failure on nova: an exhausted account is handed a fresh
    // 60-second cooldown on every request, and oldest-first chose it again
    // the instant each one lapsed — two healthy accounts never tried.
    const members = poolMembersFrom(
      [row('spent', { cooldownUntil: String(now - 5_000) }), row('healthy')],
      lanes,
      laneSlotsFor,
      now,
    );
    expect(members.get('antigravity')).toEqual([
      { credentialId: 'healthy', slots: 1 },
      { credentialId: 'spent', slots: 1 },
    ]);
  });

  it('forgets an old cooldown, so a recovered account returns to its place', () => {
    const members = poolMembersFrom(
      [row('old', { cooldownUntil: String(now - 31 * 60_000) }), row('healthy')],
      lanes,
      laneSlotsFor,
      now,
    );
    expect(members.get('antigravity')!.map((m) => m.credentialId)).toEqual(['old', 'healthy']);
  });

  it('keeps the incoming order among accounts that were never benched', () => {
    const members = poolMembersFrom([row('a'), row('b'), row('c')], lanes, laneSlotsFor, now);
    expect(members.get('antigravity')!.map((m) => m.credentialId)).toEqual(['a', 'b', 'c']);
  });

  it('drops an account the provider will not serve, or the operator switched off', () => {
    // Two accounts were signed in but not entitled to Antigravity: Google
    // 403'd every job they were handed, which is worse than the rate limit
    // they were added to relieve. These are the flags `isUsable` reads.
    for (const benched of [{ accountIneligible: 'true' }, { verificationRequired: 'true' }, { enabled: 'false' }]) {
      const members = poolMembersFrom([row('bad', benched), row('good')], lanes, laneSlotsFor, now);
      expect(members.get('antigravity'), JSON.stringify(benched)).toEqual([{ credentialId: 'good', slots: 1 }]);
    }
    // An explicit "enabled" and absent flags both mean usable.
    expect(poolMembersFrom([row('a', { enabled: 'true', accountIneligible: 'false' })], lanes, laneSlotsFor, now).get('antigravity')).toHaveLength(1);
  });

  it('keys by lane where a pool has them', () => {
    const laned = new Map<string, ReadonlySet<string | null>>([['api-wrapper', new Set(['flow'])]]);
    const members = poolMembersFrom(
      [{ id: 'g', type: 'api-wrapper', poolSlots: 2, poolLanes: { flow: 3 }, metadata: {} } as unknown as PoolMemberRow],
      laned,
      laneSlotsFor,
      now,
    );
    expect(members.get('api-wrapper:flow')).toEqual([{ credentialId: 'g', slots: 3 }]);
  });
});
