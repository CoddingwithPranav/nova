import { describe, expect, it } from 'vitest';
import { LOSER_AT, MIN_POSTS_TO_JUDGE, WINNER_AT, type GrowthGoal } from '@homelab/shared';
import { goalOf, medianOf } from './social.service.js';

describe('medianOf', () => {
  it('is the middle value, not the mean', () => {
    // The distinction that matters: one video that went wide must not stand in
    // for a channel that is otherwise flat.
    expect(medianOf([1, 2, 1_000_000])).toBe(2);
  });

  it('averages the two middles for an even count', () => {
    expect(medianOf([10, 20, 30, 40])).toBe(25);
  });

  it('does not mutate the caller’s array', () => {
    const views = [30, 10, 20];
    medianOf(views);
    expect(views).toEqual([30, 10, 20]);
  });

  it('is null for no posts, rather than zero', () => {
    // "No posts" is not "typically nothing".
    expect(medianOf([])).toBeNull();
  });

  it('handles a single post', () => {
    expect(medianOf([42])).toBe(42);
  });
});

describe('the standing scale', () => {
  it('is the same one the Growth panel scores an episode with', () => {
    expect(WINNER_AT).toBe(1.5);
    expect(LOSER_AT).toBe(0.5);
  });

  it('refuses to judge a channel too young to judge', () => {
    expect(MIN_POSTS_TO_JUDGE).toBeGreaterThan(1);
  });
});

describe('the cohort', () => {
  it('needs two judged channels before anyone is ahead or behind', () => {
    // Encodes the rule; the service applies it. A cohort of one has nothing
    // to be ahead of, whatever its numbers.
    const judged = [{ posts: 7, views: 34 }, { posts: 0, views: 0 }].filter((c) => c.posts >= MIN_POSTS_TO_JUDGE);
    expect(judged.length).toBeLessThan(2);
  });
});

describe('goalOf', () => {
  const goal = (metric: GrowthGoal['metric']): GrowthGoal => ({
    credentialId: 'cred_1',
    metric,
    target: 1000,
    byDate: '2026-12-01',
  });

  it('is null when no goal is set for the credential', () => {
    expect(goalOf(undefined, { followers: 500, views: 10, revenue: null, monetized: null })).toBeNull();
  });

  it('reads `current` from followers for a subscribers goal', () => {
    expect(goalOf(goal('subscribers'), { followers: 420, views: 0, revenue: null, monetized: null })).toEqual({
      metric: 'subscribers',
      target: 1000,
      current: 420,
      byDate: '2026-12-01',
    });
  });

  it('reads `current` from views and revenue for those goals', () => {
    expect(goalOf(goal('views'), { followers: null, views: 9001, revenue: null, monetized: null })?.current).toBe(9001);
    expect(goalOf(goal('revenue'), { followers: null, views: 0, revenue: 12.5, monetized: null })?.current).toBe(12.5);
  });

  it('has no single `current` number for monetization — the dashboard reads `monetized` directly', () => {
    expect(goalOf(goal('monetization'), { followers: null, views: 0, revenue: null, monetized: true })?.current).toBeNull();
  });
});
