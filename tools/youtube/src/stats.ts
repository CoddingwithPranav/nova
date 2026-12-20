import { z } from 'zod';
import { credential, defineTool, ToolPermanentError, ui } from '@homelab/tool-sdk';
import {
  accountStatsSchema,
  postStatsSchema,
  summarisePostStats,
  toolResult,
  unavailablePost,
  type PostStats,
} from '@homelab/shared';
import { ANALYTICS_API, bestThumbnail, callYouTube, parseDuration, toCount, type Auth } from './client.js';

/**
 * How each video is doing — views, likes, comments, watch time, shares,
 * subscribers gained — in the shape the Performance page records.
 *
 * Two reads, both cheap. `videos.list` is one unit per fifty videos from the
 * general pool; the Analytics API is a separate API with its own quota and
 * answers for every video in one report (`dimensions=video`). **No search:**
 * "recent" walks the channel's uploads playlist, one unit a page, because
 * `search.list` has a bucket of a hundred a day and a stats refresher running
 * hourly would empty it by lunchtime.
 *
 * Watch time and shares come only from Analytics, which lags a day or two
 * behind; they are null until it has them, never zero.
 */

const inputSchema = z.object({
  account: credential('google-youtube', { label: 'YouTube account' }),
  operation: ui(
    z
      .enum(['recent', 'posts'])
      .default('recent')
      .describe('Recent uploads on the channel, or the videos named below'),
    { control: 'select' },
  ),
  videoIds: ui(
    z.array(z.string().min(1)).max(50).default([]).describe('Video ids to read (up to 50)'),
    { showWhen: { field: 'operation', equals: ['posts'] } },
  ),
  limit: ui(z.number().int().min(1).max(50).default(20).describe('How many recent uploads'), {
    showWhen: { field: 'operation', equals: ['recent'] },
  }),
});

const outputSchema = z.object({
  posts: z.array(postStatsSchema),
  /** A ranked summary, written to be bound into an idea or LLM prompt. */
  summary: z.string(),
  count: z.number().int(),
  /** The channel's own numbers, recorded for the followers line. */
  account: accountStatsSchema,
});

export const youtubeStatsTool = defineTool({
  id: 'youtube.stats',
  name: 'YouTube Stats',
  version: '1.1.0',
  description: 'Views, likes, comments, watch time and shares for each video — recorded for the Performance page.',
  category: 'analytics',
  inputSchema,
  outputSchema,
  timeoutMs: 120_000,
  retry: { attempts: 3, backoffMs: 20_000 },
  idempotent: true,
  node: { icon: 'BarChart3', brand: 'youtube', label: 'YouTube Stats' },
  social: { platform: 'YOUTUBE', role: 'stats' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const { accessToken } = await ctx.credentials.get(input.account, 'google-youtube');
    if (!accessToken) {
      throw new ToolPermanentError('That YouTube account is not connected.', undefined, {
        remediation: 'Press Connect on the credential in Settings → Integrations.',
      });
    }
    const auth: Auth = { accessToken };

    await ctx.reportProgress(10, 'Finding the videos');
    const channel = await ownChannel(ctx, auth);
    const account = { followers: channel.subscribers };
    const ids = input.operation === 'posts' ? input.videoIds : await recentUploads(ctx, auth, channel.uploads, input.limit);
    if (ids.length === 0) {
      return { posts: [], summary: summarisePostStats('YOUTUBE', []), count: 0, account };
    }

    await ctx.reportProgress(35, `Reading ${ids.length} videos`);
    const listed = (await callYouTube(ctx, {
      path: '/videos',
      operation: 'videos.list',
      auth,
      query: { part: 'snippet,statistics,contentDetails,status', id: ids.join(','), maxResults: 50 },
    })) as { items?: Record<string, unknown>[] };

    const videos = listed.items ?? [];
    await ctx.reportProgress(65, 'Reading watch time from YouTube Analytics');
    const analytics = await analyticsByVideo(ctx, auth, videos).catch((error: unknown) => {
      // Watch time is the part worth having least urgently; views and likes
      // are still true without it.
      ctx.logger.warn('YouTube Analytics did not answer; watch time left empty', {
        error: error instanceof Error ? error.message : String(error),
      });
      return new Map<string, AnalyticsRow>();
    });

    const read: PostStats[] = videos.map((video) => {
      const id = String(video['id']);
      const snippet = (video['snippet'] ?? {}) as Record<string, unknown>;
      const stats = (video['statistics'] ?? {}) as Record<string, unknown>;
      const details = (video['contentDetails'] ?? {}) as Record<string, unknown>;
      const status = (video['status'] ?? {}) as Record<string, unknown>;
      const row = analytics.get(id);
      const durationSeconds = parseDuration(details['duration']);
      return {
        externalId: id,
        url: `https://www.youtube.com/watch?v=${id}`,
        title: String(snippet['title'] ?? ''),
        publishedAt: typeof snippet['publishedAt'] === 'string' ? snippet['publishedAt'] : null,
        views: toCount(stats['viewCount']),
        likes: toCount(stats['likeCount']),
        comments: toCount(stats['commentCount']),
        shares: row?.shares ?? null,
        saves: null,
        reach: null,
        impressions: null,
        watchTimeSeconds: row ? row.minutesWatched * 60 : null,
        avgViewSeconds: row?.averageViewDuration ?? null,
        followersGained: row?.subscribersGained ?? null,
        thumbnailUrl: bestThumbnail(snippet['thumbnails']) || null,
        extra: {
          durationSeconds,
          favorites: toCount(stats['favoriteCount']),
          // What YouTube shows the world — `private` on a video the lab asked
          // to be public is the unaudited-project lock, and the ingest marks
          // the post LOCKED from this.
          privacyStatus: typeof status['privacyStatus'] === 'string' ? status['privacyStatus'] : null,
        },
      };
    });

    // YouTube answers a deleted video by leaving it out — a 200, no error. So
    // a video asked for by id and not returned is reported as removed rather
    // than dropped: an omitted post looks exactly like one nobody asked for,
    // and stays LIVE on the Performance page with the views it once had.
    const returned = new Set(read.map((post) => post.externalId));
    const gone =
      input.operation === 'posts'
        ? ids
            .filter((id) => !returned.has(id))
            .map((id) =>
              unavailablePost(
                id,
                'REMOVED',
                'YouTube no longer returns this video: it was deleted, or removed by YouTube.',
                `https://www.youtube.com/watch?v=${id}`,
              ),
            )
        : [];
    const posts = [...read, ...gone];

    await ctx.reportProgress(100, `Read ${read.length} videos${gone.length > 0 ? `; ${gone.length} no longer on YouTube` : ''}`);
    return toolResult(
      { posts, summary: summarisePostStats('YOUTUBE', posts), count: posts.length, account },
      { metadata: { quotaSpent: `${input.operation === 'recent' ? 3 : 1} units from the general pool` } },
    );
  },
});

/** The connected channel: its uploads playlist and subscriber count, one unit. */
async function ownChannel(ctx: Parameters<typeof callYouTube>[0], auth: Auth) {
  const channels = (await callYouTube(ctx, {
    path: '/channels',
    operation: 'channels.list',
    auth,
    query: { part: 'contentDetails,statistics', mine: 'true' },
  })) as {
    items?: Array<{
      contentDetails?: { relatedPlaylists?: { uploads?: string } };
      statistics?: { subscriberCount?: string; hiddenSubscriberCount?: boolean };
    }>;
  };
  const channel = channels.items?.[0];
  return {
    uploads: channel?.contentDetails?.relatedPlaylists?.uploads ?? null,
    subscribers: channel?.statistics?.hiddenSubscriberCount ? null : toCount(channel?.statistics?.subscriberCount),
  };
}

/** The channel's newest uploads, via its uploads playlist — never `search.list`. */
async function recentUploads(
  ctx: Parameters<typeof callYouTube>[0],
  auth: Auth,
  uploads: string | null,
  limit: number,
): Promise<string[]> {
  if (!uploads) return [];

  const page = (await callYouTube(ctx, {
    path: '/playlistItems',
    operation: 'playlistItems.list',
    auth,
    query: { part: 'contentDetails', playlistId: uploads, maxResults: limit },
  })) as { items?: Array<{ contentDetails?: { videoId?: string } }> };
  return (page.items ?? []).map((item) => item.contentDetails?.videoId).filter((id): id is string => Boolean(id));
}

interface AnalyticsRow {
  minutesWatched: number;
  averageViewDuration: number;
  shares: number;
  subscribersGained: number;
}

/**
 * One Analytics report for every video, from the oldest one's publish date.
 *
 * `dimensions=video` with a `video==a,b,c` filter is the documented way to get
 * per-video totals in one request; a report per video would be fifty calls.
 */
export async function analyticsByVideo(
  ctx: Parameters<typeof callYouTube>[0],
  auth: Auth,
  videos: Record<string, unknown>[],
): Promise<Map<string, AnalyticsRow>> {
  const dates = videos
    .map((video) => (video['snippet'] as { publishedAt?: string } | undefined)?.publishedAt)
    .filter((date): date is string => Boolean(date))
    .sort();
  const startDate = (dates[0] ?? new Date().toISOString()).slice(0, 10);
  const endDate = new Date().toISOString().slice(0, 10);

  const report = (await callYouTube(ctx, {
    base: ANALYTICS_API,
    path: '/reports',
    operation: 'reports.query',
    auth,
    query: {
      ids: 'channel==MINE',
      startDate,
      endDate,
      dimensions: 'video',
      metrics: 'estimatedMinutesWatched,averageViewDuration,shares,subscribersGained',
      filters: `video==${videos.map((video) => String(video['id'])).join(',')}`,
      maxResults: 200,
    },
  })) as { rows?: unknown[][]; columnHeaders?: Array<{ name: string }> };

  const headers = (report.columnHeaders ?? []).map((header) => header.name);
  const at = (row: unknown[], name: string) => Number(row[headers.indexOf(name)] ?? 0) || 0;
  const byVideo = new Map<string, AnalyticsRow>();
  for (const row of report.rows ?? []) {
    byVideo.set(String(row[headers.indexOf('video')]), {
      minutesWatched: at(row, 'estimatedMinutesWatched'),
      averageViewDuration: at(row, 'averageViewDuration'),
      shares: at(row, 'shares'),
      subscribersGained: at(row, 'subscribersGained'),
    });
  }
  return byVideo;
}
