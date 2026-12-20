import { describe, expect, it, vi } from 'vitest';
import { createStatsRefresher } from './stats-refresher.js';

function fakePrisma(
  due: Array<{ id: string; platform: string; externalId: string; credentialId: string | null }>,
  open = false,
  connectedYouTube: string | null = null,
  /** YouTube channels for the daily earnings pass, and whether each was already tried today. */
  revenue: { channels: string[]; attemptedToday: Set<string> } = { channels: [], attemptedToday: new Set() },
  /** Creator-dashboard channels for the daily deep read, and how many dashboard posts are queued or running. */
  studio: { channels: Array<{ id: string; type: string }>; posting: number } = { channels: [], posting: 0 },
) {
  const created: unknown[] = [];
  const pushed: unknown[] = [];
  return {
    created,
    pushed,
    client: {
      credential: {
        findFirst: vi.fn(async () => (connectedYouTube ? { id: connectedYouTube } : null)),
        findMany: vi.fn(async (args: { where?: { type?: { in?: string[] } } } = {}) =>
          args.where?.type?.in?.includes('youtube-studio') ? studio.channels : revenue.channels.map((id) => ({ id })),
        ),
      },
      publishedPost: {
        findMany: vi.fn(async () => due),
        updateMany: vi.fn(async (args: unknown) => {
          pushed.push(args);
          return { count: 1 };
        }),
      },
      job: {
        findFirst: vi.fn(async (args: { where: { toolId?: string; input?: { equals?: string } } }) => {
          // The earnings pass asks "any attempt for this channel in the last
          // day?"; the stats pass asks "any open Job for this account?".
          if (args.where.toolId === 'youtube.analytics') {
            return revenue.attemptedToday.has(String(args.where.input?.equals)) ? { id: 'tried' } : null;
          }
          return open ? { id: 'open' } : null;
        }),
        count: vi.fn(async () => studio.posting),
        create: vi.fn(async (args: { data: unknown }) => {
          created.push(args.data);
          return { id: `job_${created.length}` };
        }),
      },
    },
  };
}

describe('stats refresher', () => {
  it('writes one QUEUED stats Job per account, batching the due posts', async () => {
    const due = [
      { id: 'p1', platform: 'YOUTUBE', externalId: 'v1', credentialId: 'yt_a' },
      { id: 'p2', platform: 'YOUTUBE', externalId: 'v2', credentialId: 'yt_a' },
      { id: 'p3', platform: 'YOUTUBE', externalId: 'v3', credentialId: 'yt_b' },
      { id: 'p4', platform: 'TIKTOK', externalId: '99', credentialId: 'tt_a' },
    ];
    const prisma = fakePrisma(due);
    const publish = vi.fn(async () => undefined);
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: publish as never, enabled: true });

    expect(await refresher.tick()).toBe(3);
    expect(prisma.created).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolId: 'youtube.stats', input: { account: 'yt_a', operation: 'posts', videoIds: ['v1', 'v2'] } }),
        expect.objectContaining({ toolId: 'youtube.stats', input: { account: 'yt_b', operation: 'posts', videoIds: ['v3'] } }),
        expect.objectContaining({ toolId: 'tiktok.stats', input: { account: 'tt_a', operation: 'posts', videoIds: ['99'] } }),
      ]),
    );
    // Below default priority, and announced so the Jobs page sees it.
    expect((prisma.created[0] as { priority: number }).priority).toBeGreaterThan(5);
    expect(publish).toHaveBeenCalledTimes(3);
    // The due posts are pushed out, so a failing read does not re-fire every minute.
    expect(prisma.pushed).toHaveLength(3);
  });

  it('skips an account whose stats Job is still open', async () => {
    const prisma = fakePrisma([{ id: 'p1', platform: 'INSTAGRAM', externalId: 'm1', credentialId: 'ig' }], true);
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: vi.fn() as never, enabled: true });
    expect(await refresher.tick()).toBe(0);
    expect(prisma.created).toHaveLength(0);
  });

  it('reads a YouTube post whose account was removed through the one connected now', async () => {
    // The channel reconnected as a new credential: its old videos have no
    // account, and a deleted one would otherwise keep its old views forever.
    const prisma = fakePrisma(
      [
        { id: 'p1', platform: 'YOUTUBE', externalId: 'old1', credentialId: null },
        { id: 'p2', platform: 'YOUTUBE', externalId: 'new1', credentialId: 'yt_now' },
      ],
      false,
      'yt_now',
    );
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: vi.fn() as never, enabled: true });
    expect(await refresher.tick()).toBe(1);
    expect(prisma.created).toEqual([
      expect.objectContaining({ input: { account: 'yt_now', operation: 'posts', videoIds: ['old1', 'new1'] } }),
    ]);
  });

  it('leaves an orphaned post alone when no account can read it', async () => {
    const prisma = fakePrisma([{ id: 'p1', platform: 'YOUTUBE', externalId: 'old1', credentialId: null }]);
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: vi.fn() as never, enabled: true });
    expect(await refresher.tick()).toBe(0);
  });

  it('does nothing when disabled', async () => {
    const prisma = fakePrisma([{ id: 'p1', platform: 'INSTAGRAM', externalId: 'm1', credentialId: 'ig' }]);
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: vi.fn() as never, enabled: false });
    expect(await refresher.tick()).toBe(0);
    expect(prisma.client.publishedPost.findMany).not.toHaveBeenCalled();
  });
});

describe('the daily earnings pass', () => {
  it('writes one Earnings Job per YouTube channel not yet tried today', async () => {
    const prisma = fakePrisma([], false, null, { channels: ['yt-a', 'yt-b'], attemptedToday: new Set() });
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: vi.fn() as never, enabled: true });
    expect(await refresher.tick()).toBe(2);
    const inputs = prisma.created.map((row) => (row as { input: { account: string; operation: string } }).input);
    expect(inputs.map((i) => i.operation)).toEqual(['revenue', 'revenue']);
    expect(inputs.map((i) => i.account).sort()).toEqual(['yt-a', 'yt-b']);
  });

  it('does not try a channel again within the day — whatever the last attempt did', async () => {
    // The first version gated on a *reading*; a channel whose grant lacks the
    // revenue scope never produces one, so it was queued again every tick:
    // 951 failed jobs in a day on nova. A failed attempt counts as tried.
    const prisma = fakePrisma([], false, null, { channels: ['yt-a', 'yt-b'], attemptedToday: new Set(['yt-a']) });
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: vi.fn() as never, enabled: true });
    expect(await refresher.tick()).toBe(1);
    expect((prisma.created[0] as { input: { account: string } }).input.account).toBe('yt-b');
  });

  it('is quiet with no YouTube channel', async () => {
    const prisma = fakePrisma([]);
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: vi.fn() as never, enabled: true });
    expect(await refresher.tick()).toBe(0);
  });
});

describe('the daily deep read', () => {
  const channels = [
    { id: 'studio-a', type: 'youtube-studio' },
    { id: 'suite-b', type: 'facebook-studio' },
  ];

  it('reads every dashboard channel, both operations, when nothing is being posted', async () => {
    const prisma = fakePrisma([], false, null, undefined, { channels, posting: 0 });
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: vi.fn() as never, enabled: true });
    await refresher.tick();
    const deep = prisma.created.filter((row) => (row as { input: { deep?: boolean } }).input.deep);
    expect(deep).toHaveLength(4);
  });

  it('waits while a dashboard post is queued or running — the browsers are the posts\' first', async () => {
    const prisma = fakePrisma([], false, null, undefined, { channels, posting: 3 });
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: vi.fn() as never, enabled: true });
    await refresher.tick();
    expect(prisma.created.filter((row) => (row as { input: { deep?: boolean } }).input.deep)).toHaveLength(0);
  });

  it('does not wait on a post parked on an outage or held for a later slot — it is not about to use a browser', async () => {
    const prisma = fakePrisma([], false, null, undefined, { channels, posting: 0 });
    const refresher = createStatsRefresher({ prisma: prisma.client as never, publish: vi.fn() as never, enabled: true });
    const now = new Date('2026-10-30T16:30:00Z');
    await refresher.tick(now);
    const where = (prisma.client.job.count.mock.calls[0] as unknown as [{ where: unknown }])[0].where;
    expect(where).toMatchObject({
      OR: [{ status: 'RUNNING' }, { status: 'QUEUED', outageSince: null, OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }] }],
    });
    expect(JSON.stringify(where)).not.toContain('"in":["QUEUED"');
  });
});
