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
import { count, FB_GRAPH, graph, unavailable, MetaAppRestrictedError } from './graph.js';

/**
 * Plays, reactions, comments and watch time for each Reel on a Page.
 *
 * **Reach is gone.** Meta retired Reels unique impressions — the nearest thing
 * to reach — on 15 June 2026, and Page reach with it; what remains at the Reel
 * level is the play count. So `reach` here is always null, which the
 * Performance page shows as "not reported", not as zero.
 *
 * A Reel belongs to one Page and only that Page's token can read its
 * insights. When the node names no Page — the stats refresher reading posts
 * across a connection — each Page's token is tried until one answers.
 */

const VIDEO_FIELDS =
  'id,title,description,created_time,permalink_url,picture,length,likes.summary(true).limit(0),comments.summary(true).limit(0)';
const INSIGHT_METRICS = ['blue_reels_play_count', 'post_video_avg_time_watched', 'post_video_view_time'];
/**
 * A timeline post — what `facebook.post` makes — has a `{page}_{post}` id and
 * none of a video's fields; asking it for `length` is an error. Reactions
 * rather than likes, which posts no longer expose on their own.
 */
const POST_FIELDS =
  'id,message,created_time,permalink_url,full_picture,shares,reactions.summary(true).limit(0),comments.summary(true).limit(0)';

/** Whether a stored id is a timeline post rather than a video. */
export function isPagePost(id: string): boolean {
  return /^\d+_\d+$/.test(id);
}

const inputSchema = z.object({
  account: credential('facebook-pages', { label: 'Facebook connection' }),
  page: ui(z.string().optional().describe('Which Page (leave empty to read across every Page)'), {
    control: 'searchable-select',
    optionsSource: 'facebook-pages',
    optionsParams: { credentialId: 'account' },
  }),
  operation: ui(
    z.enum(['recent', 'posts']).default('recent').describe('Recent Reels on the Page, or the videos named below'),
    { control: 'select' },
  ),
  videoIds: ui(z.array(z.string().min(1)).max(50).default([]).describe('Video ids to read (up to 50)'), {
    showWhen: { field: 'operation', equals: ['posts'] },
  }),
  limit: ui(z.number().int().min(1).max(50).default(20).describe('How many recent Reels'), {
    showWhen: { field: 'operation', equals: ['recent'] },
  }),
});

const outputSchema = z.object({
  posts: z.array(postStatsSchema),
  summary: z.string(),
  count: z.number().int(),
  /** Followers summed over the Pages read. */
  account: accountStatsSchema,
});

export const facebookStatsTool = defineTool({
  id: 'facebook.stats',
  name: 'Facebook Stats',
  version: '1.0.0',
  description: 'Plays, reactions, comments and watch time for each Reel on a Page — recorded for the Performance page.',
  category: 'analytics',
  inputSchema,
  outputSchema,
  timeoutMs: 180_000,
  retry: { attempts: 3, backoffMs: 30_000 },
  idempotent: true,
  node: { icon: 'BarChart3', brand: 'facebook', label: 'Facebook Stats' },
  social: { platform: 'FACEBOOK', role: 'stats' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const values = await ctx.credentials.get(input.account, 'facebook-pages');
    const tokens = pageTokens(values);
    const pageIds = input.page ? [input.page] : Object.keys(tokens);
    if (pageIds.length === 0 || (input.page && !tokens[input.page])) {
      throw new ToolPermanentError('This Facebook connection has no access to that Page.', undefined, {
        remediation: 'Press Connect on it in Settings and tick your Pages.',
      });
    }

    await ctx.reportProgress(5, 'Reading the Pages');
    let followers: number | null = null;
    for (const pageId of pageIds) {
      const page = await graph(ctx, { url: `${FB_GRAPH}/${pageId}`, token: tokens[pageId]!, what: 'Reading the Page', query: { fields: 'followers_count' } }).catch(
        () => ({}) as Record<string, unknown>,
      );
      const value = count(page['followers_count']);
      if (value !== null) followers = (followers ?? 0) + value;
    }
    const account = { followers };

    await ctx.reportProgress(10, 'Finding the Reels');
    const found: Array<{ video: Record<string, unknown>; token: string }> = [];
    const unreported: PostStats[] = [];
    let restricted: MetaAppRestrictedError | null = null;
    if (input.operation === 'recent') {
      for (const pageId of pageIds) {
        const token = tokens[pageId]!;
        const listed = await graph(ctx, {
          url: `${FB_GRAPH}/${pageId}/video_reels`,
          token,
          what: 'Listing recent Reels',
          query: { fields: VIDEO_FIELDS, limit: input.limit },
        });
        for (const video of (listed['data'] as Record<string, unknown>[] | undefined) ?? []) found.push({ video, token });
      }
    } else {
      for (const id of input.videoIds) {
        const hit = await readWithAnyToken(ctx, id, pageIds.map((pageId) => tokens[pageId]!));
        if ('video' in hit) {
          found.push(hit);
        } else if (hit.status) {
          // Gone or blocked is a fact about the post, and is recorded as one
          // — a Reel that vanishes an hour after publishing is the whole story.
          unreported.push(unavailablePost(id, hit.status, hit.error.message));
          ctx.logger.warn(`Video ${id} is ${hit.status.toLowerCase()}: ${hit.error.message}`);
          if (hit.error instanceof MetaAppRestrictedError) restricted = hit.error;
        } else {
          ctx.logger.warn(`No Page on this connection can read video ${id}: ${hit.error.message}`);
        }
      }
    }

    // Every post blocked is the app restriction itself. Recorded, not thrown:
    // a failed job records nothing, so the posts would stay LIVE on the
    // Performance page and the job would go red every hour. Recorded, each
    // post carries the reason and is re-read weekly, not hourly.
    if (restricted && found.length === 0) {
      ctx.logger.warn(`${restricted.message} — ${restricted.remediation ?? ''}`);
    }

    const posts: PostStats[] = [...unreported];
    for (const [index, { video, token }] of found.entries()) {
      await ctx.reportProgress(25 + Math.round((index / Math.max(1, found.length)) * 70), `Reading insights ${index + 1}/${found.length}`);
      const createdAt = typeof video['created_time'] === 'string' ? video['created_time'] : null;
      // A post has no video insights to ask for; its reactions are in the read.
      const insights = isPagePost(String(video['id'])) ? new Map<string, number>() : await readInsights(ctx, token, String(video['id']), createdAt);
      posts.push(toStats(video, insights));
    }

    await ctx.reportProgress(
      100,
      unreported.length > 0 ? `Read ${found.length} Reels; ${unreported.length} unavailable` : `Read ${posts.length} Reels`,
    );
    return toolResult({ posts, summary: summarisePostStats('FACEBOOK', posts), count: posts.length, account });
  },
});

export function pageTokens(values: Readonly<Record<string, string>>): Record<string, string> {
  try {
    return JSON.parse(values['pageTokens'] ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
}

/**
 * Tries each Page's token in turn. A gone or blocked answer is final — no
 * other Page will see the post either — and is returned as such; a token
 * that merely cannot read it is tried past.
 */
async function readWithAnyToken(
  ctx: ToolContext,
  id: string,
  tokens: string[],
): Promise<
  | { video: Record<string, unknown>; token: string }
  | { status: 'REMOVED' | 'BLOCKED' | null; error: Error }
> {
  let last: Error = new Error('No Page token');
  for (const token of tokens) {
    try {
      const video = await graph(ctx, {
        url: `${FB_GRAPH}/${id}`,
        token,
        what: `Reading ${isPagePost(id) ? 'post' : 'video'} ${id}`,
        query: { fields: isPagePost(id) ? POST_FIELDS : VIDEO_FIELDS },
      });
      return { video, token };
    } catch (error) {
      if (!(error instanceof ToolPermanentError)) throw error;
      const status = unavailable(error);
      if (status) return { status, error };
      last = error;
    }
  }
  return { status: null, error: last };
}

async function readInsights(
  ctx: ToolContext,
  token: string,
  videoId: string,
  createdAt: string | null,
): Promise<Map<string, number>> {
  try {
    const payload = await graph(ctx, {
      url: `${FB_GRAPH}/${videoId}/video_insights`,
      token,
      what: `Reading insights for ${videoId}`,
      query: { metric: INSIGHT_METRICS.join(',') },
    });
    const totals = new Map<string, number>();
    for (const entry of (payload['data'] as Array<Record<string, unknown>> | undefined) ?? []) {
      const value = Number((entry['values'] as Array<{ value?: unknown }> | undefined)?.[0]?.value);
      if (Number.isFinite(value)) totals.set(String(entry['name']), value);
    }
    return totals;
  } catch (error) {
    if (!(error instanceof ToolPermanentError)) throw error;
    // Insights are not ready for a Reel minutes old; reactions still are.
    // Said once per video, because a permission or a retired metric name
    // otherwise looks like a Reel nobody watched, forever.
    const ageMs = createdAt ? Date.now() - new Date(createdAt).getTime() : Number.NaN;
    ctx.logger.warn(
      ageMs < FRESH_MS
        ? `Insights for ${videoId} are not ready yet (published ${Math.round(ageMs / 60_000)} min ago)`
        : `Insights unavailable for ${videoId}: ${error.message}`,
    );
    return new Map();
  }
}

const FRESH_MS = 15 * 60_000;

function summaryCount(value: unknown): number | null {
  return count((value as { summary?: { total_count?: unknown } } | undefined)?.summary?.total_count);
}

export function toStats(video: Record<string, unknown>, insights: Map<string, number>): PostStats {
  if (isPagePost(String(video['id']))) return postToStats(video);
  const description = String(video['description'] ?? '');
  const title = String(video['title'] ?? '') || (description.split('\n')[0] ?? '').replace(/#\S+/g, '').trim();
  const avgMs = insights.get('post_video_avg_time_watched');
  const totalMs = insights.get('post_video_view_time');
  const permalink = typeof video['permalink_url'] === 'string' ? video['permalink_url'] : null;
  return {
    externalId: String(video['id']),
    url: permalink ? (permalink.startsWith('http') ? permalink : `https://www.facebook.com${permalink}`) : null,
    title: title.slice(0, 120),
    publishedAt: typeof video['created_time'] === 'string' ? video['created_time'] : null,
    views: count(insights.get('blue_reels_play_count')),
    likes: summaryCount(video['likes']),
    comments: summaryCount(video['comments']),
    shares: null,
    saves: null,
    reach: null,
    impressions: null,
    watchTimeSeconds: totalMs === undefined ? null : totalMs / 1000,
    avgViewSeconds: avgMs === undefined ? null : avgMs / 1000,
    followersGained: null,
    thumbnailUrl: typeof video['picture'] === 'string' ? video['picture'] : null,
    extra: { lengthSeconds: video['length'] ?? null },
  };
}

/** A timeline post's numbers. Facebook reports no views for one since Page reach was retired. */
export function postToStats(post: Record<string, unknown>): PostStats {
  const message = String(post['message'] ?? '');
  const permalink = typeof post['permalink_url'] === 'string' ? post['permalink_url'] : null;
  return {
    externalId: String(post['id']),
    url: permalink,
    title: (message.split('\n')[0] ?? '').replace(/#\S+/g, '').trim().slice(0, 120),
    publishedAt: typeof post['created_time'] === 'string' ? post['created_time'] : null,
    views: null,
    likes: summaryCount(post['reactions']),
    comments: summaryCount(post['comments']),
    shares: count((post['shares'] as { count?: unknown } | undefined)?.count ?? (post['shares'] === undefined ? null : 0)),
    saves: null,
    reach: null,
    impressions: null,
    watchTimeSeconds: null,
    avgViewSeconds: null,
    followersGained: null,
    thumbnailUrl: typeof post['full_picture'] === 'string' ? post['full_picture'] : null,
    extra: { kind: 'POST' },
  };
}
