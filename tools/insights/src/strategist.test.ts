import { describe, expect, it } from 'vitest';
import type { AccountPerformance, PostPerformance } from '@homelab/tool-sdk';
import type { GrowthGoal } from '@homelab/shared';
import { growthPace, paceBrief } from './strategist.js';

function account(over: Partial<AccountPerformance> = {}): AccountPerformance {
  return { followersNow: null, followersHistory: [], monetized: null, estimatedRevenueMicros: null, ...over };
}

function post(over: Partial<PostPerformance> & { views: number; watchTimeSeconds?: number }): PostPerformance {
  const { views, watchTimeSeconds, ...rest } = over;
  return {
    postId: 'p',
    platform: 'YOUTUBE',
    externalId: 'p',
    url: null,
    title: 't',
    caption: '',
    publishedAt: new Date().toISOString(),
    credentialId: 'yt',
    accountLabel: 'Demo Kitchen',
    workflowRunId: null,
    videoArtifactId: null,
    thumbnailArtifactId: null,
    lengthSeconds: 10,
    latest: { views, likes: null, comments: null, shares: null, saves: null, reach: null, watchTimeSeconds: watchTimeSeconds ?? null, avgViewSeconds: null, followersGained: null, impressions: null, ctr: null, averageViewPercent: null, shortsViewedRate: null },
    viewsAt: { h1: null, h24: null, h72: null },
    hourOfWeek: [],
    trafficSources: [],
    idea: null,
    ...rest,
  };
}

const goal = (over: Partial<GrowthGoal> = {}): GrowthGoal => ({ credentialId: 'yt_chan', metric: 'subscribers', target: 1000, byDate: '2026-11-08', ...over });

describe('growthPace', () => {
  it('reports no-goal when the channel has none set', () => {
    const pace = growthPace({ goal: null, account: account(), posts: [], now: new Date('2026-10-09') });
    expect(pace.hasGoal).toBe(false);
    expect(pace.status).toBe('no-goal');
  });

  it('reports not-enough-data with fewer than two follower readings', () => {
    const pace = growthPace({ goal: goal(), account: account({ followersNow: 500, followersHistory: [{ at: '2026-10-01T00:00:00Z', count: 500 }] }), posts: [], now: new Date('2026-10-09') });
    expect(pace.status).toBe('not-enough-data');
  });

  it('is ahead once the target is already passed', () => {
    const pace = growthPace({
      goal: goal({ target: 1000 }),
      account: account({ followersNow: 1200, followersHistory: [{ at: '2026-10-01T00:00:00Z', count: 1000 }, { at: '2026-10-08T00:00:00Z', count: 1200 }] }),
      posts: [],
      now: new Date('2026-10-09'),
    });
    expect(pace.status).toBe('ahead');
  });

  it('is on-pace when the trailing velocity already meets what the deadline needs', () => {
    // +100/day over the last week; needs (1000-500)/30 ≈ 16.7/day to hit the goal.
    const pace = growthPace({
      goal: goal({ target: 1000, byDate: '2026-11-08' }),
      account: account({ followersNow: 500, followersHistory: [{ at: '2026-10-01T00:00:00Z', count: 100 }, { at: '2026-10-08T00:00:00Z', count: 800 }] }),
      posts: [],
      now: new Date('2026-10-09'),
    });
    expect(pace.status).toBe('on-pace');
  });

  it('is behind when the trailing velocity falls short of what the deadline needs', () => {
    // +10/day over the last week; needs (1000-500)/1 day — the deadline is tomorrow.
    const pace = growthPace({
      goal: goal({ target: 1000, byDate: '2026-10-10' }),
      account: account({ followersNow: 500, followersHistory: [{ at: '2026-10-01T00:00:00Z', count: 430 }, { at: '2026-10-08T00:00:00Z', count: 500 }] }),
      posts: [],
      now: new Date('2026-10-09'),
    });
    expect(pace.status).toBe('behind');
  });

  it('reads monetization eligibility off real watch hours, not a guess', () => {
    const notEligible = growthPace({ goal: null, account: account({ followersNow: 1000 }), posts: [post({ views: 100, watchTimeSeconds: 3600 })], now: new Date() });
    expect(notEligible.monetizationEligible).toBe(false);
    expect(notEligible.monetizationGapHours).toBeGreaterThan(0);

    const eligibleByWatchHours = growthPace({ goal: null, account: account({ followersNow: 1000 }), posts: [post({ views: 100, watchTimeSeconds: 4000 * 3600 })], now: new Date() });
    expect(eligibleByWatchHours.monetizationEligible).toBe(true);

    const eligibleByShortsViews = growthPace({ goal: null, account: account({ followersNow: 1000 }), posts: [post({ views: 10_000_001, watchTimeSeconds: 0 })], now: new Date() });
    expect(eligibleByShortsViews.monetizationEligible).toBe(true);

    const notEnoughSubs = growthPace({ goal: null, account: account({ followersNow: 999 }), posts: [post({ views: 10_000_001, watchTimeSeconds: 0 })], now: new Date() });
    expect(notEnoughSubs.monetizationEligible).toBe(false);
  });

  it('reads Facebook monetization off its own thresholds, with no Shorts-views alternative', () => {
    const notEligible = growthPace({ platform: 'FACEBOOK', goal: null, account: account({ followersNow: 10_000 }), posts: [post({ views: 100, watchTimeSeconds: 3600 })], now: new Date() });
    expect(notEligible.monetizationEligible).toBe(false);
    expect(notEligible.monetizationGapHours).toBeGreaterThan(0);
    expect(notEligible.monetizationGapViews).toBeNull();

    // A huge view count alone never qualifies Facebook — only watch time does.
    const viewsAlone = growthPace({ platform: 'FACEBOOK', goal: null, account: account({ followersNow: 10_000 }), posts: [post({ views: 50_000_000, watchTimeSeconds: 0 })], now: new Date() });
    expect(viewsAlone.monetizationEligible).toBe(false);

    const eligible = growthPace({ platform: 'FACEBOOK', goal: null, account: account({ followersNow: 10_000 }), posts: [post({ views: 100, watchTimeSeconds: 10_000 * 3600 })], now: new Date() });
    expect(eligible.monetizationEligible).toBe(true);

    const notEnoughFollowers = growthPace({ platform: 'FACEBOOK', goal: null, account: account({ followersNow: 9_999 }), posts: [post({ views: 100, watchTimeSeconds: 10_000 * 3600 })], now: new Date() });
    expect(notEnoughFollowers.monetizationEligible).toBe(false);
  });
});

describe('paceBrief', () => {
  it('names the gap in plain language when behind', () => {
    const pace = growthPace({
      goal: goal({ target: 1000, byDate: '2026-10-10' }),
      account: account({ followersNow: 500, followersHistory: [{ at: '2026-10-01T00:00:00Z', count: 430 }, { at: '2026-10-08T00:00:00Z', count: 500 }] }),
      posts: [],
      now: new Date('2026-10-09'),
    });
    expect(paceBrief(pace)).toContain('behind pace');
  });

  it('says plainly when there is no goal', () => {
    const pace = growthPace({ goal: null, account: account(), posts: [], now: new Date() });
    expect(paceBrief(pace)).toContain('No growth goal is set');
  });

  it('names followers, not subscribers, and Facebook\'s own threshold for a Facebook Page', () => {
    const pace = growthPace({ platform: 'FACEBOOK', goal: goal({ target: 10_000, byDate: '2026-10-10' }), account: account({ followersNow: 500, followersHistory: [{ at: '2026-10-01T00:00:00Z', count: 430 }, { at: '2026-10-08T00:00:00Z', count: 500 }] }), posts: [], now: new Date('2026-10-09') });
    const brief = paceBrief(pace, 'FACEBOOK');
    expect(brief).toContain('10000 followers');
    expect(brief).toContain('10,000 followers');
    expect(brief).toContain('watch hours');
  });
});
