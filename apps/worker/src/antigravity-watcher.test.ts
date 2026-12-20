import { describe, expect, it, vi } from 'vitest';
import type { AntigravityAccount } from '@homelab/antigravity';
import { createAntigravityWatcher } from './antigravity-watcher.js';

const OUTAGE_SINCE = new Date('2026-09-18T10:00:00Z');

interface Parked {
  id: string;
  toolId: string;
  outageSince: Date;
}

function fakePrisma(parked: Parked[]) {
  const updates: { where: { id: { in: string[] } }; data: Record<string, unknown> }[] = [];
  return {
    updates,
    prisma: {
      job: {
        findMany: vi.fn(async () => parked),
        updateMany: vi.fn(
          async (args: { where: { id: { in: string[] } }; data: Record<string, unknown> }) => {
            updates.push(args);
            return { count: args.where.id.in.length };
          },
        ),
      },
    } as never,
  };
}

function fakeVault(rows: { id: string; name: string; metadata: Record<string, string> }[]) {
  return {
    list: vi.fn(async () => rows),
    resolve: vi.fn(async () => ({ refreshToken: 'r', projectId: 'p', managedProjectId: '' })),
  } as never;
}

const row = (id: string, metadata: Record<string, string> = {}) => ({
  id,
  name: `${id}@example.test`,
  metadata: { email: `${id}@example.test`, enabled: 'true', ...metadata },
});

describe('the Antigravity outage watcher', () => {
  it('releases parked Antigravity jobs once an account answers', async () => {
    const { prisma, updates } = fakePrisma([
      { id: 'job-1', toolId: 'antigravity.chat', outageSince: OUTAGE_SINCE },
      { id: 'job-2', toolId: 'antigravity.chat', outageSince: OUTAGE_SINCE },
    ]);
    const watcher = createAntigravityWatcher({
      prisma,
      vault: fakeVault([row('a')]),
      probe: async () => true,
    });

    expect(await watcher.tick()).toBe(2);
    expect(updates).toHaveLength(1);
    // Due now, and still marked parked: a job that fails the same way again
    // is the same outage, so the six-hour ceiling counts from the first park.
    expect(updates[0]!.data).not.toHaveProperty('outageSince');
    expect(updates[0]!.data).not.toHaveProperty('errorCode');
    expect(updates[0]!.data['scheduledFor']).toBeInstanceOf(Date);
  });

  it('leaves them parked while every account is still refusing', async () => {
    const { prisma, updates } = fakePrisma([
      { id: 'job-1', toolId: 'antigravity.chat', outageSince: OUTAGE_SINCE },
    ]);
    const watcher = createAntigravityWatcher({
      prisma,
      vault: fakeVault([row('a'), row('b')]),
      probe: async () => {
        throw new Error('retrieveUserQuotaSummary 403 at https://daily-cloudcode-pa.googleapis.com');
      },
    });

    expect(await watcher.tick()).toBe(0);
    expect(updates).toHaveLength(0);
  });

  it('ignores a job parked on something that is not Antigravity', async () => {
    // A Flow render parked on a gateway outage belongs to the other watcher.
    // Releasing it here would put it back through admission while its gateway
    // is still away.
    const { prisma } = fakePrisma([
      { id: 'job-1', toolId: 'apiwrapper.flow.text-to-video', outageSince: OUTAGE_SINCE },
    ]);
    const probe = vi.fn(async () => true);
    const watcher = createAntigravityWatcher({ prisma, vault: fakeVault([row('a')]), probe });

    expect(await watcher.tick()).toBe(0);
    // And it does not spend a token refresh finding that out.
    expect(probe).not.toHaveBeenCalled();
  });

  it('does not probe an account the row already says cannot work', async () => {
    const { prisma } = fakePrisma([
      { id: 'job-1', toolId: 'antigravity.chat', outageSince: OUTAGE_SINCE },
    ]);
    const probe = vi.fn(async () => true);
    const watcher = createAntigravityWatcher({
      prisma,
      vault: fakeVault([
        row('disabled', { enabled: 'false' }),
        row('cooling', { cooldownUntil: String(Date.now() + 60_000) }),
        row('ineligible', { accountIneligible: 'true' }),
        row('unverified', { verificationRequired: 'true' }),
      ]),
      probe,
    });

    expect(await watcher.tick()).toBe(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it('stops at the first account that answers', async () => {
    const { prisma } = fakePrisma([
      { id: 'job-1', toolId: 'antigravity.chat', outageSince: OUTAGE_SINCE },
    ]);
    const seen: string[] = [];
    const probe = vi.fn(async (account: AntigravityAccount) => {
      seen.push(account.id);
      return true;
    });
    const watcher = createAntigravityWatcher({
      prisma,
      vault: fakeVault([row('a'), row('b'), row('c')]),
      probe,
    });

    expect(await watcher.tick()).toBe(1);
    // One account back is enough: admission picks the account atomically with
    // the reservation, so this does not decide where the job lands.
    expect(seen).toEqual(['a']);
  });

  it('does nothing at all when no job is parked', async () => {
    const { prisma } = fakePrisma([]);
    const vault = fakeVault([row('a')]);
    const watcher = createAntigravityWatcher({ prisma, vault, probe: async () => true });

    expect(await watcher.tick()).toBe(0);
    // The cheap check comes first: no parked job means no credential read.
    expect((vault as unknown as { list: ReturnType<typeof vi.fn> }).list).not.toHaveBeenCalled();
  });

  it('is inert without a vault', async () => {
    const { prisma } = fakePrisma([
      { id: 'job-1', toolId: 'antigravity.chat', outageSince: OUTAGE_SINCE },
    ]);
    const watcher = createAntigravityWatcher({ prisma, vault: undefined });
    expect(await watcher.tick()).toBe(0);
  });
});
