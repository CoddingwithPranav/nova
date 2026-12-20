import { Injectable } from '@nestjs/common';
import { LOSER_AT, WINNER_AT } from '@homelab/shared';
import type { GrowthEpisode, GrowthLessons, GrowthReport, SocialPlatform, TrendingMusic } from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';

const HOUR_MS = 3_600_000;

/**
 * Performance → Growth: is the learning loop working? (docs/growth-loop.md)
 *
 * One page that answers it: every episode's 24-hour views against the
 * channel's own median, what each tried and whether it won, the lessons in
 * force (`insights.learn`'s last `node_memory` entry for the series), the
 * latest trends brief, and followers over time. Read-only, from the same
 * tables the worker writes — a post's idea comes from the `idea.generate`
 * node of its run, exactly as `ctx.performance` reads it.
 */
@Injectable()
export class GrowthService {
  constructor(private readonly prisma: PrismaService) {}

  trendingMusic(storefront?: string): Promise<TrendingMusic | null> {
    return latestTrendingMusic(this.prisma, storefront);
  }

  async report(series: string | null, days = 90): Promise<GrowthReport> {
    const db = this.prisma.client;
    const now = Date.now();
    const since = new Date(now - days * 24 * HOUR_MS);

    // Which series the lab has lessons for.
    const scopes = await db.nodeMemory.findMany({
      where: { scope: { startsWith: 'learnings:' } },
      distinct: ['scope'],
      select: { scope: true },
    });
    const seriesAvailable = scopes.map((row) => row.scope.slice('learnings:'.length)).filter((name) => name !== 'all');
    const slug = series ? slugOf(series) : null;

    // Episodes: every live post whose run had an idea node (in the series, when one is asked for).
    const posts = await db.publishedPost.findMany({
      where: { status: { in: ['LIVE', 'LOCKED'] }, publishedAt: { gt: since } },
      orderBy: { publishedAt: 'desc' },
      take: 200,
      include: { snapshots: { orderBy: { capturedAt: 'asc' }, select: { capturedAt: true, views: true } } },
    });
    const runIds = [...new Set(posts.map((post) => post.workflowRunId).filter((id): id is string => Boolean(id)))];
    const ideas = runIds.length
      ? await db.nodeRun.findMany({ where: { workflowRunId: { in: runIds }, toolId: 'idea.generate', status: 'COMPLETED' }, select: { workflowRunId: true, output: true } })
      : [];
    const ideaOf = new Map(ideas.map((row) => [row.workflowRunId, (row.output ?? {}) as Record<string, unknown>]));

    const episodes: GrowthEpisode[] = [];
    for (const post of posts) {
      const idea = post.workflowRunId ? ideaOf.get(post.workflowRunId) : undefined;
      const postSeries = typeof idea?.['series'] === 'string' ? (idea['series'] as string) : null;
      if (slug && (!postSeries || slugOf(postSeries) !== slug)) continue;
      const ageHours = (now - post.publishedAt.getTime()) / HOUR_MS;
      const mark = post.publishedAt.getTime() + 24 * HOUR_MS;
      const at24 = post.snapshots.find((snap) => snap.capturedAt.getTime() >= mark)?.views ?? null;
      const latest = (post.latest ?? {}) as Record<string, unknown>;
      const latestViews = typeof latest['views'] === 'number' ? (latest['views'] as number) : null;
      const num = (key: string): number | null => (typeof latest[key] === 'number' ? (latest[key] as number) : null);
      episodes.push({
        postId: post.id,
        platform: post.platform,
        title: post.title,
        url: post.url,
        publishedAt: post.publishedAt.toISOString(),
        episode: typeof idea?.['episode'] === 'number' && (idea['episode'] as number) > 0 ? (idea['episode'] as number) : null,
        experiment: typeof idea?.['experiment'] === 'string' && (idea['experiment'] as string).length > 0 ? (idea['experiment'] as string) : null,
        hook: typeof idea?.['hook'] === 'string' ? (idea['hook'] as string) : null,
        views: at24 ?? latestViews,
        vsMedian: null,
        verdict: ageHours < 24 ? 'too-young' : null,
        ageHours: Math.round(ageHours),
        ctr: num('ctr'),
        averageViewPercent: num('averageViewPercent'),
      });
    }

    // Medians per platform over the judged episodes, then each one's verdict.
    const medians: Partial<Record<SocialPlatform, number>> = {};
    for (const platform of new Set(episodes.map((episode) => episode.platform))) {
      const values = episodes.filter((episode) => episode.platform === platform && episode.verdict !== 'too-young' && episode.views !== null).map((episode) => episode.views!);
      if (values.length) medians[platform] = median(values);
    }
    for (const episode of episodes) {
      if (episode.verdict === 'too-young' || episode.views === null) continue;
      const med = medians[episode.platform] ?? 0;
      const ratio = med > 0 ? episode.views / med : episode.views > 0 ? WINNER_AT : 1;
      episode.vsMedian = Math.round(ratio * 100) / 100;
      episode.verdict = ratio >= WINNER_AT ? 'winner' : ratio <= LOSER_AT ? 'loser' : 'average';
    }

    // The lessons in force, and their history.
    const lessonRows = await db.nodeMemory.findMany({
      where: { scope: `learnings:${slug ?? 'all'}` },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const lessonsHistory = lessonRows.map((row) => lessonsFrom(row.value, row.createdAt, row.workflowRunId));
    const lessons = lessonsHistory[0] ?? null;

    // The latest trends brief.
    const trendsJob = await db.job.findFirst({
      where: { toolId: 'trends.research', status: 'COMPLETED' },
      orderBy: { finishedAt: 'desc' },
      select: { finishedAt: true, output: true },
    });
    const trendsOut = (trendsJob?.output ?? null) as Record<string, unknown> | null;
    const strings = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
    const trends =
      trendsJob && trendsOut && typeof trendsOut['brief'] === 'string'
        ? {
            at: (trendsJob.finishedAt ?? new Date()).toISOString(),
            brief: trendsOut['brief'] as string,
            topics: strings(trendsOut['topics']),
            formats: strings(trendsOut['formats']),
            sounds: strings(trendsOut['sounds']),
            briefBy: ['gemini', 'rules'].includes(String(trendsOut['briefBy'])) ? (trendsOut['briefBy'] as 'gemini' | 'rules') : null,
            sourcesRead: strings(trendsOut['sourcesRead']),
            sourcesSkipped: Array.isArray(trendsOut['sourcesSkipped'])
              ? (trendsOut['sourcesSkipped'] as Array<Record<string, unknown>>)
                  .filter((entry) => typeof entry?.['source'] === 'string')
                  .map((entry) => ({ source: String(entry['source']), reason: String(entry['reason'] ?? '') }))
              : [],
          }
        : null;

    // The topic portfolio's latest proposals, if insights.review-portfolio has ever run.
    const portfolioRow = await db.nodeMemory.findFirst({
      where: { scope: 'portfolio:suggestions' },
      orderBy: { createdAt: 'desc' },
    });
    const portfolio = portfolioRow ? portfolioFrom(portfolioRow.value, portfolioRow.createdAt) : null;

    // Followers over time, per platform.
    const followerRows = await db.accountMetricSnapshot.findMany({
      where: { capturedAt: { gt: since }, followers: { not: null } },
      orderBy: { capturedAt: 'asc' },
      select: { platform: true, capturedAt: true, followers: true },
    });
    const byPlatform = new Map<SocialPlatform, Array<{ at: string; followers: number }>>();
    for (const row of followerRows) {
      const list = byPlatform.get(row.platform) ?? [];
      list.push({ at: row.capturedAt.toISOString(), followers: row.followers! });
      byPlatform.set(row.platform, list);
    }

    return {
      series,
      seriesAvailable,
      episodes,
      medians,
      lessons,
      lessonsHistory,
      trends,
      followers: [...byPlatform.entries()].map(([platform, list]) => ({ platform, series: thin(list, 60) })),
      portfolio,
    };
  }
}

/** The newest `music.trending` result. Null until one has run. */
export async function latestTrendingMusic(prisma: PrismaService, storefront?: string): Promise<TrendingMusic | null> {
  const job = await prisma.client.job.findFirst({
    where: { toolId: 'music.trending', status: 'COMPLETED', ...(storefront ? { input: { path: ['storefront'], equals: storefront } } : {}) },
    orderBy: { finishedAt: 'desc' },
    select: { id: true, finishedAt: true, output: true },
  });
  const out = (job?.output ?? null) as Record<string, unknown> | null;
  if (!job || !out || !Array.isArray(out['tracks'])) return null;
  const raw = out['tracks'] as Array<Record<string, unknown>>;

  // The output names the preview files as they were when the job finished.
  // Anything since — retention, a cleanup, a hand delete — is invisible to
  // it, and a player pointed at a missing id gets a 404 body and reports
  // "Format error" as if the audio were bad. One read of which rows are
  // still READY, and the card offers a player only for those.
  const claimed = raw
    .map((track) => (track['preview'] as Record<string, unknown> | null | undefined)?.['artifactId'])
    .filter((id): id is string => typeof id === 'string');
  const present = new Set(
    claimed.length > 0
      ? (await prisma.client.artifact.findMany({ where: { id: { in: claimed }, status: 'READY' }, select: { id: true } })).map((row) => row.id)
      : [],
  );

  const tracks = raw.map((track) => {
    const preview = track['preview'] as Record<string, unknown> | null | undefined;
    const id = preview && typeof preview['artifactId'] === 'string' ? (preview['artifactId'] as string) : null;
    return {
      rank: typeof track['rank'] === 'number' ? (track['rank'] as number) : 0,
      title: String(track['title'] ?? ''),
      artist: String(track['artist'] ?? ''),
      genre: typeof track['genre'] === 'string' ? (track['genre'] as string) : null,
      link: typeof track['link'] === 'string' ? (track['link'] as string) : null,
      artworkUrl: typeof track['artworkUrl'] === 'string' ? (track['artworkUrl'] as string) : null,
      previewArtifactId: id && present.has(id) ? id : null,
    };
  });
  return {
    readAt: typeof out['readAt'] === 'string' ? (out['readAt'] as string) : (job.finishedAt ?? new Date()).toISOString(),
    storefront: String(out['storefront'] ?? ''),
    licence: String(out['licence'] ?? ''),
    jobId: job.id,
    tracks,
  };
}

function lessonsFrom(value: unknown, at: Date, workflowRunId: string | null): GrowthLessons {
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const lessons = (record['lessons'] && typeof record['lessons'] === 'object' ? record['lessons'] : {}) as Record<string, unknown>;
  const strings = (entry: unknown) => (Array.isArray(entry) ? entry.filter((item): item is string => typeof item === 'string') : []);
  const num = (entry: unknown) => (typeof entry === 'number' ? entry : 0);
  return {
    at: at.toISOString(),
    workflowRunId,
    brief: typeof record['brief'] === 'string' ? record['brief'] : '',
    keep: strings(lessons['keep']),
    stop: strings(lessons['stop']),
    experiment: typeof lessons['experiment'] === 'string' ? lessons['experiment'] : '',
    bestHourLocal: typeof lessons['bestHourLocal'] === 'number' ? lessons['bestHourLocal'] : null,
    judged: num(record['judged']),
    winners: num(record['winners']),
    losers: num(record['losers']),
    source: record['source'] === 'model' || record['source'] === 'rules' ? record['source'] : null,
  };
}

export function portfolioFrom(value: unknown, at: Date): GrowthReport['portfolio'] {
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const str = (entry: unknown, fallback = '') => (typeof entry === 'string' ? entry : fallback);
  const num = (entry: unknown) => (typeof entry === 'number' ? entry : 0);
  const topics = (Array.isArray(record['topics']) ? record['topics'] : [])
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    .map((entry) => ({
      key: str(entry['key']),
      label: str(entry['label']),
      status: (['winning', 'losing', 'even', 'tooYoung'] as const).includes(entry['status'] as never) ? (entry['status'] as 'winning' | 'losing' | 'even' | 'tooYoung') : 'even',
      judged: num(entry['judged']),
      winners: num(entry['winners']),
      losers: num(entry['losers']),
    }));
  const proposals = (Array.isArray(record['proposals']) ? record['proposals'] : [])
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    .map((entry) => ({
      key: str(entry['key']),
      label: str(entry['label']),
      action: (['disable', 'increase', 'watch'] as const).includes(entry['action'] as never) ? (entry['action'] as 'disable' | 'increase' | 'watch') : 'watch',
      reason: str(entry['reason']),
      from: typeof entry['from'] === 'string' ? entry['from'] : null,
      to: typeof entry['to'] === 'string' ? entry['to'] : null,
    }));
  return { at: at.toISOString(), topics, proposals };
}

function slugOf(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** At most `max` points, evenly spread, keeping the last. */
function thin<T>(list: T[], max: number): T[] {
  if (list.length <= max) return list;
  const step = list.length / max;
  const out: T[] = [];
  for (let i = 0; i < max; i += 1) out.push(list[Math.floor(i * step)]!);
  out[out.length - 1] = list[list.length - 1]!;
  return out;
}
