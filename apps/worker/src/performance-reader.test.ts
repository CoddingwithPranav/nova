import { describe, expect, it, vi } from 'vitest';
import { createPerformanceReader } from './performance-reader.js';

function fakePrisma(options: {
  posts?: unknown[];
  ideas?: unknown[];
  accountSnapshots?: unknown[];
} = {}) {
  return {
    publishedPost: {
      findMany: vi.fn(async () => options.posts ?? []),
    },
    nodeRun: {
      findMany: vi.fn(async () => options.ideas ?? []),
    },
    accountMetricSnapshot: {
      findMany: vi.fn(async () => options.accountSnapshots ?? []),
    },
  };
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'post_1',
    platform: 'YOUTUBE',
    externalId: 'abc123',
    url: 'https://youtube.com/shorts/abc123',
    title: 'A Short',
    caption: '',
    publishedAt: new Date('2026-10-01T00:00:00Z'),
    credentialId: 'cred_1',
    accountLabel: 'Demo Kitchen',
    workflowRunId: null,
    videoArtifactId: null,
    thumbnailArtifactId: null,
    latest: { views: 100, likes: 5, comments: 1 },
    snapshots: [],
    ...overrides,
  };
}

describe('createPerformanceReader — posts', () => {
  it('reports nulls, not a crash, for a legacy row with no snapshot extra', async () => {
    const prisma = fakePrisma({ posts: [row()] });
    const reader = createPerformanceReader(prisma as never);
    const [post] = await reader.posts();
    expect(post!.lengthSeconds).toBeNull();
    expect(post!.latest.ctr).toBeNull();
    expect(post!.latest.averageViewPercent).toBeNull();
    expect(post!.latest.shortsViewedRate).toBeNull();
  });

  it('reads CTR, retention, shorts-viewed-rate and length from the newest snapshot\'s extra, not from PublishedPost.latest', async () => {
    const prisma = fakePrisma({
      posts: [
        row({
          snapshots: [
            { capturedAt: new Date('2026-10-01T06:00:00Z'), views: 50, impressions: 400, extra: { ctr: 0.04, averageViewPercent: 0.3, shortsViewedRate: 0.5, studio: { duration_seconds: 9.8 } } },
            { capturedAt: new Date('2026-10-02T06:00:00Z'), views: 100, impressions: 900, extra: { ctr: 0.06, averageViewPercent: 0.4, shortsViewedRate: 0.6, studio: { duration_seconds: 9.8 } } },
          ],
        }),
      ],
    });
    const reader = createPerformanceReader(prisma as never);
    const [post] = await reader.posts();
    expect(post!.lengthSeconds).toBe(9.8);
    expect(post!.latest.ctr).toBe(0.06);
    expect(post!.latest.averageViewPercent).toBe(0.4);
    expect(post!.latest.shortsViewedRate).toBe(0.6);
    expect(post!.latest.impressions).toBe(900);
  });
});

describe('createPerformanceReader — account', () => {
  it('reads the newest follower/monetization reading and the full history', async () => {
    const prisma = fakePrisma({
      accountSnapshots: [
        { capturedAt: new Date('2026-09-01T00:00:00Z'), followers: 400, monetized: false, estimatedRevenueMicros: null },
        { capturedAt: new Date('2026-10-01T00:00:00Z'), followers: 950, monetized: false, estimatedRevenueMicros: null },
      ],
    });
    const reader = createPerformanceReader(prisma as never);
    const account = await reader.account('cred_1', 90);
    expect(account.followersNow).toBe(950);
    expect(account.followersHistory).toHaveLength(2);
    expect(account.monetized).toBe(false);
  });

  it('reports nulls for a channel with no readings yet', async () => {
    const prisma = fakePrisma({});
    const reader = createPerformanceReader(prisma as never);
    const account = await reader.account('cred_new');
    expect(account.followersNow).toBeNull();
    expect(account.followersHistory).toEqual([]);
    expect(account.monetized).toBeNull();
  });
});
