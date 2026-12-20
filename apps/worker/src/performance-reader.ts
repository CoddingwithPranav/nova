import type { PrismaClient } from '@homelab/db';
import type { PerformanceQuery, PostPerformance, ToolPerformance } from '@homelab/tool-sdk';

/**
 * `ctx.performance`, backed by `published_post`, `post_metric_snapshot` and
 * the idea node's output on each post's run (docs/adr/0031).
 *
 * Read-only, like everything a tool sees of the lab. Only posts still up
 * (LIVE, LOCKED) count: a removed or hidden post's numbers are frozen and
 * would teach the wrong lesson. `viewsAt` is the nearest snapshot *at or
 * after* each mark, so a post read hourly reports its 24-hour views from the
 * reading nearest 24 h — and null until there is one, never a guess.
 */
const HOUR_MS = 3_600_000;
const MARKS = { h1: 1, h24: 24, h72: 72 } as const;

export function createPerformanceReader(prisma: PrismaClient): ToolPerformance {
  return {
    async account(credentialId: string, sinceDays = 90) {
      const days = Math.max(1, Math.min(365, Math.floor(sinceDays)));
      const since = new Date(Date.now() - days * 24 * HOUR_MS);
      const rows = await prisma.accountMetricSnapshot.findMany({
        where: { credentialId, capturedAt: { gt: since } },
        orderBy: { capturedAt: 'asc' },
      });
      const newest = rows.at(-1) ?? null;
      return {
        followersNow: newest?.followers ?? null,
        followersHistory: rows.map((row) => ({ at: row.capturedAt.toISOString(), count: row.followers ?? null })),
        monetized: newest?.monetized ?? null,
        estimatedRevenueMicros: newest?.estimatedRevenueMicros !== null && newest?.estimatedRevenueMicros !== undefined ? Number(newest.estimatedRevenueMicros) : null,
      };
    },
    async posts(query: PerformanceQuery = {}): Promise<PostPerformance[]> {
      const sinceDays = Math.max(1, Math.min(365, Math.floor(query.sinceDays ?? 30)));
      const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)));
      const since = new Date(Date.now() - sinceDays * 24 * HOUR_MS);

      const rows = await prisma.publishedPost.findMany({
        where: {
          status: { in: ['LIVE', 'LOCKED'] },
          publishedAt: { gt: since },
          ...(query.platforms?.length ? { platform: { in: query.platforms as never[] } } : {}),
          ...(query.credentialIds?.length ? { credentialId: { in: [...query.credentialIds] } } : {}),
        },
        orderBy: { publishedAt: 'desc' },
        take: limit,
        include: { snapshots: { orderBy: { capturedAt: 'asc' } } },
      });

      // The idea node of each post's run, read once for all of them.
      const runIds = [...new Set(rows.map((row) => row.workflowRunId).filter((id): id is string => Boolean(id)))];
      const ideas = runIds.length
        ? await prisma.nodeRun.findMany({
            where: { workflowRunId: { in: runIds }, toolId: 'idea.generate', status: 'COMPLETED' },
            select: { workflowRunId: true, output: true },
          })
        : [];
      const ideaOf = new Map(ideas.map((row) => [row.workflowRunId, ideaFrom(row.output)]));

      const out: PostPerformance[] = [];
      for (const row of rows) {
        const idea = row.workflowRunId ? (ideaOf.get(row.workflowRunId) ?? null) : null;
        if (query.series && idea?.series !== query.series) continue;
        const latest = (row.latest ?? {}) as Record<string, unknown>;
        // `PublishedPost.latest` never carries an `extra` key — that lives on
        // each `PostMetricSnapshot` row instead, keyed by whatever the stats
        // tool stashed there (CTR, retention, the raw Studio video object).
        const newestSnapshot = row.snapshots.at(-1);
        const extra = (newestSnapshot?.extra ?? undefined) as Record<string, unknown> | undefined;
        const studio = extra?.['studio'] as Record<string, unknown> | undefined;
        const published = row.publishedAt.getTime();
        const at = (hours: number) => {
          const mark = published + hours * HOUR_MS;
          const hit = row.snapshots.find((snap) => snap.capturedAt.getTime() >= mark);
          return hit?.views ?? null;
        };
        out.push({
          postId: row.id,
          platform: row.platform,
          externalId: row.externalId,
          url: row.url,
          title: row.title,
          caption: row.caption,
          publishedAt: row.publishedAt.toISOString(),
          credentialId: row.credentialId,
          accountLabel: row.accountLabel,
          workflowRunId: row.workflowRunId,
          videoArtifactId: row.videoArtifactId,
          thumbnailArtifactId: row.thumbnailArtifactId,
          lengthSeconds: num(studio?.['duration_seconds']),
          latest: {
            views: num(latest['views']),
            likes: num(latest['likes']),
            comments: num(latest['comments']),
            shares: num(latest['shares']),
            saves: num(latest['saves']),
            reach: num(latest['reach']),
            watchTimeSeconds: num(latest['watchTimeSeconds']),
            avgViewSeconds: num(latest['avgViewSeconds']),
            followersGained: num(latest['followersGained']),
            impressions: num(latest['impressions']) ?? num(newestSnapshot?.impressions),
            ctr: num(extra?.['ctr']),
            averageViewPercent: num(extra?.['averageViewPercent']),
            shortsViewedRate: num(extra?.['shortsViewedRate']),
          },
          viewsAt: { h1: at(MARKS.h1), h24: at(MARKS.h24), h72: at(MARKS.h72) },
          hourOfWeek: hourOfWeekOf(extra?.['hourOfWeek']),
          trafficSources: trafficSourcesOf(extra?.['trafficSources']),
          idea,
        });
      }
      return out;
    },
  };
}

function ideaFrom(output: unknown): PostPerformance['idea'] {
  if (!output || typeof output !== 'object') return null;
  const value = output as Record<string, unknown>;
  const str = (key: string) => (typeof value[key] === 'string' && (value[key] as string).length > 0 ? (value[key] as string) : null);
  return {
    title: str('title'),
    hook: str('hook'),
    theme: str('theme'),
    episode: typeof value['episode'] === 'number' && value['episode'] > 0 ? value['episode'] : null,
    experiment: str('experiment'),
    series: str('series'),
    arc: typeof value['arc'] === 'number' && value['arc'] > 0 ? value['arc'] : null,
    arcPosition: typeof value['arcPosition'] === 'number' && value['arcPosition'] > 0 ? value['arcPosition'] : null,
    arcTitle: str('arcTitle'),
  };
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** `extra.hourOfWeek`/`extra.trafficSources` (`tools/gateway`'s `tableRows`) rows, read generically. */
function tableRowsOf(value: unknown): Array<{ dimension: unknown; views: number | null }> {
  if (!Array.isArray(value)) return [];
  return value
    .filter((row): row is { dimension: unknown; value: unknown } => typeof row === 'object' && row !== null && 'dimension' in row)
    .map((row) => ({ dimension: row.dimension, views: num(row.value) }));
}
function hourOfWeekOf(value: unknown): PostPerformance['hourOfWeek'] {
  return tableRowsOf(value)
    .map((row) => ({ hour: num(row.dimension), views: row.views }))
    .filter((row): row is { hour: number; views: number | null } => row.hour !== null);
}
function trafficSourcesOf(value: unknown): PostPerformance['trafficSources'] {
  return tableRowsOf(value)
    .map((row) => ({ source: typeof row.dimension === 'string' ? row.dimension : String(row.dimension ?? ''), views: row.views }))
    .filter((row) => row.source.length > 0);
}
