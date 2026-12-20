import { describe, expect, it, vi } from 'vitest';
import type { IdeaNiche } from '@homelab/shared';
import { unwrapToolResult } from '@homelab/shared';
import type { PostPerformance, ToolContext } from '@homelab/tool-sdk';
import { insightsReviewPortfolioTool } from './portfolio.js';

function niche(over: Partial<IdeaNiche> & { key: string; label: string }): IdeaNiche {
  return {
    niche: 'test niche',
    direction: '',
    language: 'English',
    region: 'IN',
    enabled: true,
    cadence: 'daily',
    format: 'story',
    originality: 'original',
    ...over,
  } as IdeaNiche;
}

function post(over: Partial<PostPerformance> & { views: number; hoursAgo: number; title: string }): PostPerformance {
  const { views, hoursAgo, title, ...rest } = over;
  return {
    postId: title,
    platform: 'YOUTUBE',
    externalId: title,
    url: null,
    title,
    caption: '',
    publishedAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    credentialId: 'yt',
    accountLabel: 'Demo Kitchen',
    workflowRunId: null,
    videoArtifactId: null,
    thumbnailArtifactId: null,
    lengthSeconds: 10,
    latest: { views, likes: 1, comments: 0, shares: null, saves: null, reach: null, watchTimeSeconds: null, avgViewSeconds: 5, followersGained: null, impressions: null, ctr: null, averageViewPercent: null, shortsViewedRate: null },
    viewsAt: { h1: null, h24: views, h72: null },
    hourOfWeek: [],
    trafficSources: [],
    idea: null,
    ...rest,
  };
}

function ctx(niches: IdeaNiche[], postsBySeries: Record<string, PostPerformance[]>): ToolContext {
  return {
    jobId: 'job_1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    signal: new AbortController().signal,
    reportProgress: vi.fn(async () => undefined),
    performance: {
      posts: vi.fn(async (query?: { series?: string }) => postsBySeries[query?.series ?? ''] ?? []),
      account: vi.fn(async () => ({ followersNow: null, followersHistory: [], monetized: null, estimatedRevenueMicros: null })),
    },
    memory: { recent: vi.fn(async () => []), append: vi.fn(async () => undefined) },
    settings: { places: vi.fn(), ideas: vi.fn(async () => ({ enabled: true, hourLocal: 6, timeZone: 'Asia/Kolkata', count: 8, niches })) },
  } as unknown as ToolContext;
}

describe('insights.reviewPortfolio', () => {
  it('leaves a topic alone (tooYoung), not enough posts to judge yet', async () => {
    const niches = [niche({ key: 'foodzoo', label: 'Demo Kitchen' })];
    const posts = { Demo Kitchen: [post({ title: 'a', views: 100, hoursAgo: 72 })] };
    const { output } = unwrapToolResult(await insightsReviewPortfolioTool.execute({ lookbackDays: 60, minAgeHours: 24 }, ctx(niches, posts))) as {
      output: { topics: Array<{ status: string }>; proposals: unknown[] };
    };
    expect(output.topics[0]!.status).toBe('tooYoung');
    expect(output.proposals).toEqual([]);
  });

  it('proposes disabling a topic with more losers than winners against its own median', async () => {
    const niches = [niche({ key: 'foodzoo', label: 'Demo Kitchen' })];
    // Median of [10,15,100,100,1000] is 100: the two low posts are losers
    // (<=0.5x), the two mid posts are average, the one high post a winner —
    // two losers outnumber one winner.
    const posts = {
      Demo Kitchen: [
        post({ title: 'a', views: 10, hoursAgo: 72 }),
        post({ title: 'b', views: 15, hoursAgo: 72 }),
        post({ title: 'c', views: 100, hoursAgo: 72 }),
        post({ title: 'd', views: 100, hoursAgo: 72 }),
        post({ title: 'e', views: 1000, hoursAgo: 72 }),
      ],
    };
    const { output } = unwrapToolResult(await insightsReviewPortfolioTool.execute({ lookbackDays: 60, minAgeHours: 24 }, ctx(niches, posts))) as {
      output: { topics: Array<{ status: string }>; proposals: Array<{ action: string; key: string }> };
    };
    expect(output.topics[0]!.status).toBe('losing');
    expect(output.proposals).toEqual([expect.objectContaining({ action: 'disable', key: 'foodzoo' })]);
  });

  it('proposes a faster cadence for a topic with more winners than losers against its own median', async () => {
    const niches = [niche({ key: 'foodzoo', label: 'Demo Kitchen', cadence: 'weekly' })];
    // Median of [10,100,100,1000,1000] is 100: one loser, two average, two winners.
    const posts = {
      Demo Kitchen: [
        post({ title: 'a', views: 10, hoursAgo: 72 }),
        post({ title: 'b', views: 100, hoursAgo: 72 }),
        post({ title: 'c', views: 100, hoursAgo: 72 }),
        post({ title: 'd', views: 1000, hoursAgo: 72 }),
        post({ title: 'e', views: 1000, hoursAgo: 72 }),
      ],
    };
    const { output } = unwrapToolResult(await insightsReviewPortfolioTool.execute({ lookbackDays: 60, minAgeHours: 24 }, ctx(niches, posts))) as {
      output: { proposals: Array<{ action: string; from: string; to: string }> };
    };
    expect(output.proposals).toEqual([expect.objectContaining({ action: 'increase', from: 'weekly', to: 'every-3-days' })]);
  });

  it('proposes nothing for a disabled topic — it is never read at all', async () => {
    const niches = [niche({ key: 'foodzoo', label: 'Demo Kitchen', enabled: false })];
    const { output } = unwrapToolResult(await insightsReviewPortfolioTool.execute({ lookbackDays: 60, minAgeHours: 24 }, ctx(niches, {}))) as {
      output: { topics: unknown[]; proposals: unknown[] };
    };
    expect(output.topics).toEqual([]);
    expect(output.proposals).toEqual([]);
  });
});
