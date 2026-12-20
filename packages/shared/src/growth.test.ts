import { describe, expect, it } from 'vitest';
import type { PlatformTotals } from './social.js';
import { growthLines, niceTicks } from './growth.js';

const row = (platform: PlatformTotals['platform'], daily: PlatformTotals['daily']): PlatformTotals => ({
  platform,
  posts: 0,
  views: 0,
  likes: 0,
  comments: 0,
  shares: 0,
  saves: 0,
  previous: { views: 0, likes: 0, comments: 0, shares: 0 },
  daily,
  followers: null,
});

const day = (date: string, views: number, followers: number | null = null) => ({ date, views, likes: views / 10, comments: 1, followers });

describe('growthLines', () => {
  const platforms = [
    row('YOUTUBE', [day('d1', 10), day('d2', 20), day('d3', 5)]),
    row('TIKTOK', [day('d1', 0, null), day('d2', 0, 100), day('d3', 0, 120)]),
  ];

  it('gives gains per day, or runs them up when cumulative', () => {
    expect(growthLines(platforms, new Set(['YOUTUBE']), 'views', false)[0]!.values).toEqual([10, 20, 5]);
    expect(growthLines(platforms, new Set(['YOUTUBE']), 'views', true)[0]!.values).toEqual([10, 30, 35]);
  });

  it('never accumulates followers, and starts the line where recording began', () => {
    const [line] = growthLines(platforms, new Set(['TIKTOK']), 'followers', true);
    expect(line!.values).toEqual([null, 100, 120]);
    expect(line!.firstIndex).toBe(1);
    expect(line!.last).toBe(120);
  });

  it('keeps only the visible platforms, in the given order', () => {
    expect(growthLines(platforms, new Set(['TIKTOK', 'YOUTUBE']), 'likes', false).map((line) => line.platform)).toEqual(['YOUTUBE', 'TIKTOK']);
  });
});

describe('niceTicks', () => {
  it('lands on round numbers below the maximum', () => {
    expect(niceTicks(10_700)).toEqual([5000, 10000]);
    expect(niceTicks(0)).toEqual([]);
    expect(niceTicks(7)).toEqual([2.5, 5]);
  });
});
