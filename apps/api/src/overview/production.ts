import type { ProductionSummary } from '@homelab/shared';

/**
 * The counting behind `GET /overview/production`, on plain rows so it can be
 * tested without Postgres. The service fetches the narrow columns and hands
 * them here.
 */

export const DAILY_DAYS = 14;
const DAY = 86_400_000;

export interface ProductionRows {
  artifacts: Array<{ kind: string; createdAt: Date; final: boolean }>;
  workflows: Array<{ id: string; scheduled: boolean; lastRunAt: Date | null }>;
  runs: Array<{ status: string; createdAt: Date; finishedAt: Date | null }>;
  posts: Array<{ publishedAt: Date }>;
  jobs: { running: number; queued: number; waiting: number; failed24h: number };
}

export function summariseProduction(rows: ProductionRows, now = new Date()): ProductionSummary {
  const weekAgo = new Date(now.getTime() - 7 * DAY);
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const firstDay = new Date(dayStart.getTime() - (DAILY_DAYS - 1) * DAY);

  const dailyOf = (dates: readonly Date[]) => {
    const buckets = new Array<number>(DAILY_DAYS).fill(0);
    for (const date of dates) {
      if (date < firstDay) continue;
      const index = Math.min(DAILY_DAYS - 1, Math.floor((date.getTime() - firstDay.getTime()) / DAY));
      buckets[index] = (buckets[index] ?? 0) + 1;
    }
    return buckets;
  };

  const ofKind = (kind: string) => rows.artifacts.filter((artifact) => artifact.kind === kind);
  const videos = ofKind('VIDEO');
  const images = ofKind('IMAGE');
  const audio = ofKind('AUDIO');

  return {
    videos: {
      total: videos.length,
      finals: videos.filter((artifact) => artifact.final).length,
      last7d: videos.filter((artifact) => artifact.createdAt >= weekAgo).length,
      daily: dailyOf(videos.map((artifact) => artifact.createdAt)),
    },
    images: { total: images.length, last7d: images.filter((artifact) => artifact.createdAt >= weekAgo).length },
    audio: { total: audio.length, last7d: audio.filter((artifact) => artifact.createdAt >= weekAgo).length },
    workflows: {
      total: rows.workflows.length,
      scheduled: rows.workflows.filter((workflow) => workflow.scheduled).length,
      active7d: rows.workflows.filter((workflow) => workflow.lastRunAt && workflow.lastRunAt >= weekAgo).length,
    },
    runs: {
      last7d: rows.runs.filter((run) => run.createdAt >= weekAgo).length,
      failed7d: rows.runs.filter((run) => run.status === 'FAILED' && run.createdAt >= weekAgo).length,
      finishedToday: rows.runs.filter((run) => run.finishedAt && run.finishedAt >= dayStart).length,
      running: rows.runs.filter((run) => run.status === 'RUNNING' || run.status === 'QUEUED').length,
      daily: dailyOf(rows.runs.map((run) => run.createdAt)),
    },
    posts: {
      total: rows.posts.length,
      last7d: rows.posts.filter((post) => post.publishedAt >= weekAgo).length,
      daily: dailyOf(rows.posts.map((post) => post.publishedAt)),
    },
    jobs: rows.jobs,
    generatedAt: now.toISOString(),
  };
}
