import { describe, expect, it } from 'vitest';
import { dailySeries } from './daily-series.js';

const now = new Date('2026-09-12T18:00:00Z');
const at = (daysAgo: number, hour = 12) => new Date(Date.UTC(2026, 8, 12 - daysAgo, hour));

describe('dailySeries', () => {
  it('credits the gain between readings to the later reading’s day, for views, likes and comments', () => {
    const series = dailySeries({
      now,
      days: 7,
      readings: [
        { postId: 'p', capturedAt: at(2), views: 100, likes: 10, comments: 1 },
        { postId: 'p', capturedAt: at(1), views: 160, likes: 14, comments: 3 },
        { postId: 'p', capturedAt: at(0), views: 170, likes: 14, comments: 3 },
      ],
      baseline: new Map([['p', { postId: 'p', capturedAt: at(9), views: 40, likes: 4, comments: 0 }]]),
      followers: [],
    });
    expect(series).toHaveLength(7);
    const byDate = Object.fromEntries(series.map((point) => [point.date, point]));
    expect(byDate['2026-09-10']).toMatchObject({ views: 60, likes: 6, comments: 1 });
    expect(byDate['2026-09-11']).toMatchObject({ views: 60, likes: 4, comments: 2 });
    expect(byDate['2026-09-12']).toMatchObject({ views: 10, likes: 0, comments: 0 });
  });

  it('never counts a drop as negative growth', () => {
    const series = dailySeries({
      now,
      days: 3,
      readings: [
        { postId: 'p', capturedAt: at(1), views: 100, likes: 10, comments: 0 },
        { postId: 'p', capturedAt: at(0), views: 90, likes: 8, comments: 0 },
      ],
      baseline: new Map(),
      followers: [],
    });
    expect(series.at(-1)).toMatchObject({ views: 0, likes: 0 });
  });

  it('carries followers forward across days with no reading, sums accounts, and stays null before recording began', () => {
    const series = dailySeries({
      now,
      days: 5,
      readings: [],
      baseline: new Map(),
      followers: [
        { credentialId: 'a', capturedAt: at(2), followers: 1000 },
        { credentialId: 'a', capturedAt: at(0), followers: 1010 },
        { credentialId: 'b', capturedAt: at(1), followers: 200 },
      ],
    });
    expect(series.map((point) => point.followers)).toEqual([null, null, 1000, 1200, 1210]);
  });
});
