import { describe, expect, it, vi } from 'vitest';
import { createPolicyGuard, type FlaggedPost } from './policy-guard.js';

function fakePrisma(rows: FlaggedPost[]) {
  return {
    publishedPost: {
      findMany: vi.fn(async () => rows),
    },
    credential: {
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  };
}

function post(over: Partial<FlaggedPost> = {}): FlaggedPost {
  return {
    id: 'p1',
    platform: 'YOUTUBE',
    title: 'A video',
    url: 'https://youtube.com/watch?v=1',
    status: 'LOCKED',
    credentialId: 'yt_a',
    accountLabel: 'Demo Kitchen',
    updatedAt: new Date(),
    ...over,
  };
}

describe('policy guard', () => {
  it('alerts on every post the notifier reports as newly flagged', async () => {
    const prisma = fakePrisma([post({ id: 'p1' }), post({ id: 'p2', status: 'REMOVED' })]);
    const policyRisk = vi.fn(async () => true);
    const accountPolicyRisk = vi.fn(async () => undefined);
    const guard = createPolicyGuard({ prisma: prisma as never, notifier: { policyRisk, accountPolicyRisk } as never, enabled: true });

    expect(await guard.tick()).toBe(2);
    expect(policyRisk).toHaveBeenCalledTimes(2);
  });

  it('counts only what the notifier says is genuinely new', async () => {
    const prisma = fakePrisma([post({ id: 'p1' }), post({ id: 'p2' })]);
    const policyRisk = vi.fn(async (p: FlaggedPost) => p.id === 'p1');
    const guard = createPolicyGuard({ prisma: prisma as never, notifier: { policyRisk, accountPolicyRisk: vi.fn() } as never, enabled: true });

    expect(await guard.tick()).toBe(1);
  });

  it('escalates to an account alert once three or more flagged posts share a credential', async () => {
    const rows = [post({ id: 'p1' }), post({ id: 'p2', status: 'BLOCKED' }), post({ id: 'p3', status: 'REMOVED' })];
    const prisma = fakePrisma(rows);
    const accountPolicyRisk = vi.fn(async () => undefined);
    const guard = createPolicyGuard({
      prisma: prisma as never,
      notifier: { policyRisk: vi.fn(async () => true), accountPolicyRisk } as never,
      enabled: true,
    });

    await guard.tick();
    expect(accountPolicyRisk).toHaveBeenCalledWith({ credentialId: 'yt_a', accountLabel: 'Demo Kitchen', platform: 'YOUTUBE', count: 3, windowDays: 14 });
  });

  it('benches the credential once it crosses the account-risk threshold', async () => {
    const rows = [post({ id: 'p1' }), post({ id: 'p2', status: 'BLOCKED' }), post({ id: 'p3', status: 'REMOVED' })];
    const prisma = fakePrisma(rows);
    const guard = createPolicyGuard({
      prisma: prisma as never,
      notifier: { policyRisk: vi.fn(async () => true), accountPolicyRisk: vi.fn(async () => undefined) } as never,
      enabled: true,
    });

    await guard.tick();
    expect(prisma.credential.updateMany).toHaveBeenCalledWith({
      where: { id: 'yt_a', OR: [{ bannedAt: null }, { banClearedAt: { not: null } }] },
      data: { bannedAt: expect.any(Date), banReason: '3 flagged posts in 14 days', banClearedAt: null },
    });
  });

  it('never benches an account below the threshold', async () => {
    const rows = [post({ id: 'p1' }), post({ id: 'p2', status: 'BLOCKED' })];
    const prisma = fakePrisma(rows);
    const guard = createPolicyGuard({
      prisma: prisma as never,
      notifier: { policyRisk: vi.fn(async () => true), accountPolicyRisk: vi.fn(async () => undefined) } as never,
      enabled: true,
    });

    await guard.tick();
    expect(prisma.credential.updateMany).not.toHaveBeenCalled();
  });

  it('does not escalate below the threshold, or across different accounts', async () => {
    const rows = [post({ id: 'p1', credentialId: 'yt_a' }), post({ id: 'p2', credentialId: 'yt_b' })];
    const prisma = fakePrisma(rows);
    const accountPolicyRisk = vi.fn(async () => undefined);
    const guard = createPolicyGuard({
      prisma: prisma as never,
      notifier: { policyRisk: vi.fn(async () => true), accountPolicyRisk } as never,
      enabled: true,
    });

    await guard.tick();
    expect(accountPolicyRisk).not.toHaveBeenCalled();
  });

  it('ignores a post with no credential for the account-level escalation', async () => {
    const rows = [post({ id: 'p1', credentialId: null }), post({ id: 'p2', credentialId: null }), post({ id: 'p3', credentialId: null })];
    const prisma = fakePrisma(rows);
    const accountPolicyRisk = vi.fn(async () => undefined);
    const guard = createPolicyGuard({
      prisma: prisma as never,
      notifier: { policyRisk: vi.fn(async () => true), accountPolicyRisk } as never,
      enabled: true,
    });

    await guard.tick();
    expect(accountPolicyRisk).not.toHaveBeenCalled();
  });

  it('does nothing when disabled', async () => {
    const prisma = fakePrisma([post()]);
    const policyRisk = vi.fn(async () => true);
    const guard = createPolicyGuard({ prisma: prisma as never, notifier: { policyRisk, accountPolicyRisk: vi.fn() } as never, enabled: false });

    expect(await guard.tick()).toBe(0);
    expect(policyRisk).not.toHaveBeenCalled();
  });
});
