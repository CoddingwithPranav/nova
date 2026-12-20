import { describe, expect, it } from 'vitest';
import { DAILY_DAYS, summariseProduction } from './production.js';

const now = new Date('2026-09-12T15:00:00Z');
const daysAgo = (days: number, hours = 0) => new Date(now.getTime() - days * 86_400_000 - hours * 3_600_000);

describe('summariseProduction', () => {
  it('counts videos, finals and the last week, and buckets them by day', () => {
    const summary = summariseProduction(
      {
        artifacts: [
          { kind: 'VIDEO', createdAt: daysAgo(0, 1), final: true },
          { kind: 'VIDEO', createdAt: daysAgo(3), final: false },
          { kind: 'VIDEO', createdAt: daysAgo(30), final: true },
          { kind: 'IMAGE', createdAt: daysAgo(1), final: false },
        ],
        workflows: [],
        runs: [],
        posts: [],
        jobs: { running: 0, queued: 0, waiting: 0, failed24h: 0 },
      },
      now,
    );
    expect(summary.videos).toMatchObject({ total: 3, finals: 2, last7d: 2 });
    expect(summary.videos.daily).toHaveLength(DAILY_DAYS);
    expect(summary.videos.daily.at(-1)).toBe(1);
    expect(summary.videos.daily.reduce((sum, count) => sum + count, 0)).toBe(2);
    expect(summary.images.total).toBe(1);
  });

  it('counts workflows that are scheduled or ran this week, and runs by outcome', () => {
    const summary = summariseProduction(
      {
        artifacts: [],
        workflows: [
          { id: 'a', scheduled: true, lastRunAt: daysAgo(1) },
          { id: 'b', scheduled: false, lastRunAt: daysAgo(20) },
          { id: 'c', scheduled: false, lastRunAt: null },
        ],
        runs: [
          { status: 'COMPLETED', createdAt: daysAgo(0, 2), finishedAt: daysAgo(0, 1) },
          { status: 'FAILED', createdAt: daysAgo(2), finishedAt: daysAgo(2) },
          { status: 'RUNNING', createdAt: daysAgo(0, 0.5), finishedAt: null },
          { status: 'COMPLETED', createdAt: daysAgo(10), finishedAt: daysAgo(10) },
        ],
        posts: [{ publishedAt: daysAgo(1) }, { publishedAt: daysAgo(9) }],
        jobs: { running: 1, queued: 2, waiting: 0, failed24h: 1 },
      },
      now,
    );
    expect(summary.workflows).toEqual({ total: 3, scheduled: 1, active7d: 1 });
    expect(summary.runs).toMatchObject({ last7d: 3, failed7d: 1, running: 1 });
    expect(summary.runs.finishedToday).toBe(1);
    expect(summary.posts).toMatchObject({ total: 2, last7d: 1 });
    expect(summary.jobs.queued).toBe(2);
  });
});
