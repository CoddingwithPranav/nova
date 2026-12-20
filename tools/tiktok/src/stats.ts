import { z } from 'zod';
import { credential, defineTool, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { accountStatsSchema, postStatsSchema, summarisePostStats, toolResult, type PostStats } from '@homelab/shared';
import { tiktok } from './client.js';

/**
 * Views, likes, comments and shares for each TikTok video.
 *
 * TikTok's Display API reports those four and nothing else — no reach, no
 * watch time, no saves — so the rest are null. A private post published by
 * this lab has no public video id (TikTok returns one only for public posts),
 * so it is recorded under its publish id and cannot be read back here until
 * it is made public; "recent" still finds it, under its real id.
 */

const FIELDS = 'id,title,video_description,create_time,cover_image_url,share_url,duration,view_count,like_count,comment_count,share_count';

const inputSchema = z.object({
  account: credential('tiktok', { label: 'TikTok account' }),
  operation: ui(
    z.enum(['recent', 'posts']).default('recent').describe('Recent videos on the account, or the videos named below'),
    { control: 'select' },
  ),
  videoIds: ui(z.array(z.string().min(1)).max(50).default([]).describe('Video ids to read (up to 50)'), {
    showWhen: { field: 'operation', equals: ['posts'] },
  }),
  limit: ui(z.number().int().min(1).max(20).default(20).describe('How many recent videos (TikTok returns 20 at most)'), {
    showWhen: { field: 'operation', equals: ['recent'] },
  }),
});

const outputSchema = z.object({
  posts: z.array(postStatsSchema),
  summary: z.string(),
  count: z.number().int(),
  account: accountStatsSchema,
});

export const tiktokStatsTool = defineTool({
  id: 'tiktok.stats',
  name: 'TikTok Stats',
  version: '1.0.0',
  description: 'Views, likes, comments and shares for each video — recorded for the Performance page.',
  category: 'analytics',
  inputSchema,
  outputSchema,
  timeoutMs: 120_000,
  retry: { attempts: 3, backoffMs: 20_000 },
  idempotent: true,
  node: { icon: 'BarChart3', brand: 'tiktok', label: 'TikTok Stats' },
  social: { platform: 'TIKTOK', role: 'stats' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const values = await ctx.credentials.get(input.account, 'tiktok');
    const token = values['accessToken'];
    if (!token) {
      throw new ToolPermanentError('That TikTok account is not connected.', undefined, {
        remediation: 'Press Connect on it in Settings → Integrations.',
      });
    }

    await ctx.reportProgress(10, 'Reading the account');
    const info = await tiktok(ctx, { path: '/user/info/', token, method: 'GET', query: { fields: 'follower_count' }, what: 'Reading the account' }).catch(
      () => ({}) as Record<string, unknown>,
    );
    const account = { followers: num((info['user'] as { follower_count?: unknown } | undefined)?.follower_count) };

    await ctx.reportProgress(20, 'Reading the videos');
    let videos: Record<string, unknown>[] = [];
    if (input.operation === 'recent') {
      const listed = await tiktok(ctx, {
        path: '/video/list/',
        token,
        query: { fields: FIELDS },
        body: { max_count: input.limit },
        what: 'Listing recent videos',
      });
      videos = (listed['videos'] as Record<string, unknown>[] | undefined) ?? [];
    } else {
      // A publish id stands in for a private post's video id; TikTok cannot
      // be asked about it.
      const ids = input.videoIds.filter((id) => !id.startsWith('publish:'));
      for (let start = 0; start < ids.length; start += 20) {
        const queried = await tiktok(ctx, {
          path: '/video/query/',
          token,
          query: { fields: FIELDS },
          body: { filters: { video_ids: ids.slice(start, start + 20) } },
          what: 'Reading videos',
        });
        videos.push(...((queried['videos'] as Record<string, unknown>[] | undefined) ?? []));
      }
    }

    const posts = videos.map(toStats);
    await ctx.reportProgress(100, `Read ${posts.length} videos`);
    return toolResult({ posts, summary: summarisePostStats('TIKTOK', posts), count: posts.length, account });
  },
});

function num(value: unknown): number | null {
  const parsed = Number(value);
  return value === undefined || value === null || !Number.isFinite(parsed) ? null : Math.max(0, Math.round(parsed));
}

export function toStats(video: Record<string, unknown>): PostStats {
  const description = String(video['video_description'] ?? '');
  const created = Number(video['create_time']);
  return {
    externalId: String(video['id']),
    url: typeof video['share_url'] === 'string' ? video['share_url'] : null,
    title: (String(video['title'] ?? '') || (description.split('\n')[0] ?? '')).replace(/#\S+/g, '').trim().slice(0, 120),
    publishedAt: Number.isFinite(created) && created > 0 ? new Date(created * 1000).toISOString() : null,
    views: num(video['view_count']),
    likes: num(video['like_count']),
    comments: num(video['comment_count']),
    shares: num(video['share_count']),
    saves: null,
    reach: null,
    impressions: null,
    watchTimeSeconds: null,
    avgViewSeconds: null,
    followersGained: null,
    thumbnailUrl: typeof video['cover_image_url'] === 'string' ? video['cover_image_url'] : null,
    extra: { durationSeconds: video['duration'] ?? null },
  };
}
