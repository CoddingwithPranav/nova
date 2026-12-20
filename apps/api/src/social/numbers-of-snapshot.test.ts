import { describe, expect, it } from 'vitest';
import type { PostMetricSnapshot } from '@homelab/db';
import { numbersOfSnapshot } from './social.service.js';

function snapshot(over: Partial<PostMetricSnapshot> = {}): PostMetricSnapshot {
  return {
    id: 's1',
    postId: 'p1',
    capturedAt: new Date(),
    views: 100,
    likes: 5,
    comments: 1,
    shares: null,
    saves: null,
    reach: null,
    impressions: null,
    watchTimeSeconds: null,
    avgViewSeconds: null,
    followersGained: null,
    extra: null,
    ...over,
  } as PostMetricSnapshot;
}

describe('numbersOfSnapshot', () => {
  it('reads real columns directly', () => {
    const numbers = numbersOfSnapshot(snapshot());
    expect(numbers['views']).toBe(100);
    expect(numbers['likes']).toBe(5);
    expect(numbers['shares']).toBeNull();
  });

  it('reads CTR, retention and shorts-viewed-rate from extra — there is no column for them', () => {
    const numbers = numbersOfSnapshot(snapshot({ extra: { ctr: 0.07, averageViewPercent: 0.35, shortsViewedRate: 0.5 } }));
    expect(numbers['ctr']).toBe(0.07);
    expect(numbers['averageViewPercent']).toBe(0.35);
    expect(numbers['shortsViewedRate']).toBe(0.5);
  });

  it('is null for those three when extra has nothing, never a crash', () => {
    const numbers = numbersOfSnapshot(snapshot({ extra: null }));
    expect(numbers['ctr']).toBeNull();
    expect(numbers['averageViewPercent']).toBeNull();
    expect(numbers['shortsViewedRate']).toBeNull();
  });
});
