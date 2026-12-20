import { z } from 'zod';
import { credential, defineTool, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import {
  accountStatsSchema,
  postStatsSchema,
  summarisePostStats,
  toolResult,
  unavailablePost,
  type PostStats,
} from '@homelab/shared';
import { count, graph, IG_GRAPH, unavailable, MetaAppRestrictedError } from './graph.js';

/**
 * Views, reach, likes, comments, shares, saves and watch time for each post.
 *
 * Instagram's insight metrics change under their feet — `plays` was retired
 * for `views` in 2025, and a request naming one retired metric fails the
 * whole call. So the full list is asked for first and, if Instagram refuses
 * it, a conservative list that every media type still answers. Watch time
 * arrives in milliseconds and is stored in seconds.
 */

const REEL_METRICS = [
  'views',
  'reach',
  'likes',
  'comments',
  'shares',
  'saved',
  'total_interactions',
  'ig_reels_avg_watch_time',
  'ig_reels_video_view_total_time',
];
const SAFE_METRICS = ['views', 'reach', 'saved', 'shares'];

const MEDIA_FIELDS = 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count,thumbnail_url,media_url';

const inputSchema = z.object({
  account: credential('instagram', { label: 'Instagram account' }),
  operation: ui(
    z.enum(['recent', 'posts']).default('recent').describe('Recent posts on the account, or the media named below'),
    { control: 'select' },
  ),
  videoIds: ui(z.array(z.string().min(1)).max(50).default([]).describe('Media ids to read (up to 50)'), {
    showWhen: { field: 'operation', equals: ['posts'] },
  }),
  limit: ui(z.number().int().min(1).max(50).default(20).describe('How many recent posts'), {
    showWhen: { field: 'operation', equals: ['recent'] },
  }),
});

const outputSchema = z.object({
  posts: z.array(postStatsSchema),
  summary: z.string(),
  count: z.number().int(),
  account: accountStatsSchema,
});

export const instagramStatsTool = defineTool({
  id: 'instagram.stats',
  name: 'Instagram Stats',
  version: '1.0.0',
  description: 'Views, reach, likes, comments, shares, saves and watch time for each post — recorded for the Performance page.',
  category: 'analytics',
  inputSchema,
  outputSchema,
  timeoutMs: 180_000,
  retry: { attempts: 3, backoffMs: 30_000 },
  idempotent: true,
  node: { icon: 'BarChart3', brand: 'instagram', label: 'Instagram Stats' },
  social: { platform: 'INSTAGRAM', role: 'stats' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const values = await ctx.credentials.get(input.account, 'instagram');
    const token = values['accessToken'];
    if (!token) {
      throw new ToolPermanentError('That Instagram account is not connected.', undefined, {
        remediation: 'Press Connect on it in Settings → Integrations.',
      });
    }
    const userId = values['accountId'] || 'me';

    await ctx.reportProgress(5, 'Reading the account');
    const me = await graph(ctx, { url: `${IG_GRAPH}/me`, token, what: 'Reading the account', query: { fields: 'followers_count' } }).catch(
      () => ({}) as Record<string, unknown>,
    );
    const account = { followers: count(me['followers_count']) };

    await ctx.reportProgress(10, 'Finding the posts');
    let media: Record<string, unknown>[];
    const unreported: PostStats[] = [];
    let restricted: MetaAppRestrictedError | null = null;
    if (input.operation === 'recent') {
      const listed = await graph(ctx, {
        url: `${IG_GRAPH}/${userId}/media`,
        token,
        what: 'Listing recent posts',
        query: { fields: MEDIA_FIELDS, limit: input.limit },
      });
      media = (listed['data'] as Record<string, unknown>[] | undefined) ?? [];
    } else {
      media = [];
      for (const id of input.videoIds) {
        try {
          media.push(await graph(ctx, { url: `${IG_GRAPH}/${id}`, token, what: `Reading post ${id}`, query: { fields: MEDIA_FIELDS } }));
        } catch (error) {
          // One post the platform will not report on must not cost the rest
          // their numbers — and it is itself a fact worth recording.
          const status = unavailable(error);
          if (!status) throw error;
          unreported.push(unavailablePost(id, status, error instanceof Error ? error.message : String(error)));
          ctx.logger.warn(`Post ${id} is ${status.toLowerCase()}: ${error instanceof Error ? error.message : String(error)}`);
          if (error instanceof MetaAppRestrictedError) restricted = error;
        }
      }
    }

    // Every post blocked is the app restriction itself. Recorded, not thrown:
    // a failed job records nothing, so the posts would stay LIVE on the
    // Performance page and the job would go red every hour. Recorded, each
    // post carries the reason and is re-read weekly, not hourly.
    if (restricted && media.length === 0) {
      ctx.logger.warn(`${restricted.message} — ${restricted.remediation ?? ''}`);
    }

    const posts: PostStats[] = [...unreported];
    for (const [index, item] of media.entries()) {
      await ctx.reportProgress(20 + Math.round((index / Math.max(1, media.length)) * 75), `Reading insights ${index + 1}/${media.length}`);
      const insights = await readInsights(ctx, token, String(item['id']), String(item['media_product_type'] ?? ''));
      posts.push(toStats(item, insights));
    }

    await ctx.reportProgress(
      100,
      unreported.length > 0 ? `Read ${media.length} posts; ${unreported.length} unavailable` : `Read ${posts.length} posts`,
    );
    return toolResult({ posts, summary: summarisePostStats('INSTAGRAM', posts), count: posts.length, account });
  },
});

/** Metric name → total, with the retired-metric fallback described above. */
export async function readInsights(
  ctx: ToolContext,
  token: string,
  mediaId: string,
  productType: string,
): Promise<Map<string, number>> {
  const attempt = async (metrics: string[]) =>
    graph(ctx, { url: `${IG_GRAPH}/${mediaId}/insights`, token, what: `Reading insights for ${mediaId}`, query: { metric: metrics.join(',') } });

  let payload: Record<string, unknown>;
  try {
    payload = await attempt(productType === 'REELS' ? REEL_METRICS : SAFE_METRICS.concat(['likes', 'comments']));
  } catch (error) {
    if (!(error instanceof ToolPermanentError)) throw error;
    try {
      payload = await attempt(SAFE_METRICS);
    } catch {
      // A post too new for insights, or a story — the counts on the media
      // object still stand.
      return new Map();
    }
  }
  return insightTotals(payload);
}

export function insightTotals(payload: Record<string, unknown>): Map<string, number> {
  const totals = new Map<string, number>();
  for (const entry of (payload['data'] as Array<Record<string, unknown>> | undefined) ?? []) {
    const name = String(entry['name'] ?? '');
    const total = (entry['total_value'] as { value?: unknown } | undefined)?.value;
    const series = (entry['values'] as Array<{ value?: unknown }> | undefined)?.[0]?.value;
    const value = Number(total ?? series);
    if (name && Number.isFinite(value)) totals.set(name, value);
  }
  return totals;
}

export function toStats(item: Record<string, unknown>, insights: Map<string, number>): PostStats {
  const caption = String(item['caption'] ?? '');
  const avgMs = insights.get('ig_reels_avg_watch_time');
  const totalMs = insights.get('ig_reels_video_view_total_time');
  return {
    externalId: String(item['id']),
    url: typeof item['permalink'] === 'string' ? item['permalink'] : null,
    title: (caption.split('\n')[0] ?? '').replace(/#\S+/g, '').trim().slice(0, 120),
    publishedAt: typeof item['timestamp'] === 'string' ? item['timestamp'] : null,
    views: count(insights.get('views')),
    likes: count(insights.get('likes') ?? item['like_count']),
    comments: count(insights.get('comments') ?? item['comments_count']),
    shares: count(insights.get('shares')),
    saves: count(insights.get('saved')),
    reach: count(insights.get('reach')),
    impressions: null,
    watchTimeSeconds: totalMs === undefined ? null : totalMs / 1000,
    avgViewSeconds: avgMs === undefined ? null : avgMs / 1000,
    followersGained: null,
    thumbnailUrl:
      typeof item['thumbnail_url'] === 'string'
        ? item['thumbnail_url']
        : item['media_type'] === 'IMAGE' && typeof item['media_url'] === 'string'
          ? item['media_url']
          : null,
    extra: {
      mediaType: item['media_type'] ?? null,
      productType: item['media_product_type'] ?? null,
      totalInteractions: insights.get('total_interactions') ?? null,
    },
  };
}
