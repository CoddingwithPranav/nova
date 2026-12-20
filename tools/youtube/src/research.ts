import { z } from 'zod';
import { credential, defineTool, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  bestThumbnail,
  callYouTube,
  parseDuration,
  toCount,
  type Auth,
} from './client.js';

/**
 * Content research on YouTube.
 *
 * Output is flat and small on purpose: the next node is usually a language
 * model, and the raw API response spends its context on `etag` and eleven
 * thumbnail sizes.
 *
 * **Search is the scarce resource.** `search.list` has its own bucket of 100
 * calls a day, separate from the general 10 000-unit pool, and exhausting it
 * returns 403 even with the pool untouched. Everything else here costs one unit
 * from the general pool. So "List channel videos" reads the channel's uploads
 * playlist rather than searching it — same answer, roughly a hundredth of the
 * scarce budget — and the search operations say what they are spending.
 */

const OPERATIONS = [
  'searchVideos',
  'searchChannels',
  'getVideo',
  'getChannel',
  'listChannelVideos',
] as const;
type Operation = (typeof OPERATIONS)[number];

const needs = (...operations: Operation[]) => ({
  showWhen: { field: 'operation', equals: [...operations] },
});

const inputSchema = z.object({
  operation: ui(z.enum(OPERATIONS).default('searchVideos').describe('What to look up'), {
    control: 'select',
    options: [
      { value: 'searchVideos', label: 'Search videos (spends search quota)' },
      { value: 'searchChannels', label: 'Search channels (spends search quota)' },
      { value: 'getVideo', label: 'Get a video' },
      { value: 'getChannel', label: 'Get a channel' },
      { value: 'listChannelVideos', label: 'List a channel’s videos (cheap)' },
    ],
  }),

  /**
   * Either credential works, and the key is preferred where it can be used.
   *
   * An API key reads public data without spending the OAuth grant, and it does
   * not need the publish scopes — so someone who only wants research need not
   * connect their channel at all.
   */
  apiKey: credential('google-api-key', { label: 'Google API key', optional: true }),
  account: credential('google-youtube', { label: 'YouTube account', optional: true }),

  query: ui(z.string().max(200).optional().describe('What to search for'), {
    placeholder: 'AI agents',
    ...needs('searchVideos', 'searchChannels'),
  }),

  videoId: ui(z.string().max(40).optional().describe('The video id'), needs('getVideo')),

  channelId: ui(
    z.string().max(60).optional().describe('The channel id, starting `UC…`'),
    needs('getChannel', 'listChannelVideos'),
  ),

  order: ui(
    z
      .enum(['relevance', 'date', 'viewCount', 'rating', 'title'])
      .default('relevance')
      .describe('How to sort the results'),
    { control: 'select', ...needs('searchVideos', 'searchChannels') },
  ),

  publishedAfter: ui(
    z.string().optional().describe('Only results published after this'),
    { control: 'datetime', ...needs('searchVideos', 'searchChannels') },
  ),

  regionCode: ui(
    z.string().length(2).optional().describe('Bias results to a country'),
    { control: 'searchable-select', optionsSource: 'countries', ...needs('searchVideos') },
  ),

  limit: z.number().int().min(1).max(50).default(20).describe('How many results'),

  /**
   * A search returns ids and titles but no statistics. Fetching them is one
   * extra unit from the *general* pool for the whole page — cheap, and the
   * difference between a list of titles and something worth researching with.
   */
  withStatistics: z
    .boolean()
    .default(true)
    .describe('Also fetch view, like and comment counts'),
});

const videoSchema = z.object({
  videoId: z.string(),
  title: z.string(),
  description: z.string(),
  channelId: z.string(),
  channelTitle: z.string(),
  publishedAt: z.string(),
  thumbnail: z.string(),
  url: z.string(),
  duration: z.number(),
  viewCount: z.number().nullable(),
  likeCount: z.number().nullable(),
  commentCount: z.number().nullable(),
  tags: z.array(z.string()),
});

const channelSchema = z.object({
  channelId: z.string(),
  title: z.string(),
  description: z.string(),
  publishedAt: z.string(),
  thumbnail: z.string(),
  url: z.string(),
  subscriberCount: z.number().nullable(),
  videoCount: z.number().nullable(),
  viewCount: z.number().nullable(),
  uploadsPlaylistId: z.string(),
});

const outputSchema = z.object({
  videos: z.array(videoSchema),
  channels: z.array(channelSchema),
  count: z.number(),
});

export const youtubeResearchTool = defineTool({
  id: 'youtube.research',
  name: 'YouTube Research',
  version: '1.0.0',
  description: 'Search videos and channels, or read one, with statistics — shaped for a model.',
  category: 'network',
  inputSchema,
  outputSchema,

  timeoutMs: 90_000,
  retry: { attempts: 3, backoffMs: 3000 },
  idempotent: true,
  node: { icon: 'Youtube', brand: 'youtube' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const auth = await resolveAuth(input, ctx);
    const started = Date.now();
    let searchCalls = 0;

    const result = await (async () => {
      switch (input.operation) {
        case 'searchVideos': {
          searchCalls += 1;
          const page = (await callYouTube(ctx, {
            path: '/search',
            operation: 'search.list',
            auth,
            query: {
              part: 'snippet',
              type: 'video',
              q: require_(input.query, 'query'),
              order: input.order,
              maxResults: input.limit,
              publishedAfter: toRfc3339(input.publishedAfter),
              regionCode: input.regionCode,
            },
          })) as SearchPage;

          const ids = (page.items ?? [])
            .map((item) => item.id?.videoId)
            .filter((id): id is string => Boolean(id));

          const videos = input.withStatistics
            ? await fetchVideos(ctx, auth, ids)
            : (page.items ?? []).map((item) => videoFromSnippet(item.id?.videoId ?? '', item));

          return { videos, channels: [] };
        }

        case 'searchChannels': {
          searchCalls += 1;
          const page = (await callYouTube(ctx, {
            path: '/search',
            operation: 'search.list',
            auth,
            query: {
              part: 'snippet',
              type: 'channel',
              q: require_(input.query, 'query'),
              order: input.order,
              maxResults: input.limit,
              publishedAfter: toRfc3339(input.publishedAfter),
            },
          })) as SearchPage;

          const ids = (page.items ?? [])
            .map((item) => item.id?.channelId ?? item.snippet?.channelId)
            .filter((id): id is string => Boolean(id));

          return { videos: [], channels: await fetchChannels(ctx, auth, ids) };
        }

        case 'getVideo':
          return {
            videos: await fetchVideos(ctx, auth, [require_(input.videoId, 'videoId')]),
            channels: [],
          };

        case 'getChannel':
          return {
            videos: [],
            channels: await fetchChannels(ctx, auth, [require_(input.channelId, 'channelId')]),
          };

        case 'listChannelVideos': {
          // The cheap path, and the reason it exists: `search.list` would cost
          // one of only a hundred daily searches, while reading the uploads
          // playlist costs two units from the ten-thousand-unit general pool.
          const [channel] = await fetchChannels(ctx, auth, [
            require_(input.channelId, 'channelId'),
          ]);
          if (!channel?.uploadsPlaylistId) {
            throw new ToolPermanentError('That channel publishes no uploads playlist.', undefined, {
              remediation: 'Check the channel id — it should start with `UC`.',
            });
          }

          const playlist = (await callYouTube(ctx, {
            path: '/playlistItems',
            operation: 'playlistItems.list',
            auth,
            query: {
              part: 'contentDetails',
              playlistId: channel.uploadsPlaylistId,
              maxResults: input.limit,
            },
          })) as PlaylistPage;

          const ids = (playlist.items ?? [])
            .map((item) => item.contentDetails?.videoId)
            .filter((id): id is string => Boolean(id));

          return { videos: await fetchVideos(ctx, auth, ids), channels: [] };
        }
      }
    })();

    const count = result.videos.length + result.channels.length;

    return toolResult(
      { ...result, count },
      {
        metadata: {
          operation: input.operation,
          authenticatedWith: auth.apiKey ? 'api-key' : 'oauth',
          // Surfaced because the search bucket is only a hundred a day and
          // nothing else will tell an operator they are eating it.
          searchQuotaSpent: searchCalls,
        },
        metrics: { durationMs: Date.now() - started, returned: count, searchCalls },
      },
    );
  },
});

/**
 * Prefers the API key.
 *
 * It reads public data without spending the OAuth grant, and it needs none of
 * the publish scopes — so someone who only wants research need never connect
 * their channel.
 */
async function resolveAuth(
  input: z.infer<typeof inputSchema>,
  ctx: ToolContext,
): Promise<Auth> {
  if (input.apiKey) {
    return { apiKey: (await ctx.credentials.get(input.apiKey, 'google-api-key'))['apiKey'] };
  }
  if (input.account) {
    return {
      accessToken: (await ctx.credentials.get(input.account, 'google-youtube'))['accessToken'],
    };
  }
  throw new ToolPermanentError('This node has no YouTube credential.', undefined, {
    remediation:
      'Choose a Google API key for public research, or a connected YouTube account. Add one in Settings → Integrations.',
  });
}

interface SearchPage {
  items?: Array<{
    id?: { videoId?: string; channelId?: string };
    snippet?: Record<string, unknown> & { channelId?: string };
  }>;
}

interface PlaylistPage {
  items?: Array<{ contentDetails?: { videoId?: string } }>;
}

interface VideoPage {
  items?: Array<{
    id?: string;
    snippet?: Record<string, unknown>;
    statistics?: Record<string, unknown>;
    contentDetails?: Record<string, unknown>;
  }>;
}

interface ChannelPage {
  items?: Array<{
    id?: string;
    snippet?: Record<string, unknown>;
    statistics?: Record<string, unknown>;
    contentDetails?: { relatedPlaylists?: { uploads?: string } };
  }>;
}

/** One call for up to fifty ids — the whole page for a single unit. */
async function fetchVideos(
  ctx: ToolContext,
  auth: Auth,
  ids: string[],
): Promise<z.infer<typeof videoSchema>[]> {
  if (ids.length === 0) return [];

  const page = (await callYouTube(ctx, {
    path: '/videos',
    operation: 'videos.list',
    auth,
    query: { part: 'snippet,statistics,contentDetails', id: ids.join(','), maxResults: 50 },
  })) as VideoPage;

  return (page.items ?? []).map((item) => {
    const snippet = item.snippet ?? {};
    const statistics = item.statistics ?? {};
    const id = item.id ?? '';
    return {
      videoId: id,
      title: String(snippet['title'] ?? ''),
      description: String(snippet['description'] ?? ''),
      channelId: String(snippet['channelId'] ?? ''),
      channelTitle: String(snippet['channelTitle'] ?? ''),
      publishedAt: String(snippet['publishedAt'] ?? ''),
      thumbnail: bestThumbnail(snippet['thumbnails']),
      url: `https://www.youtube.com/watch?v=${id}`,
      duration: parseDuration(item.contentDetails?.['duration']),
      // Null rather than zero: a channel that hides its like count is not a
      // channel with no likes, and a model told "0 likes" will say so.
      viewCount: toCount(statistics['viewCount']),
      likeCount: toCount(statistics['likeCount']),
      commentCount: toCount(statistics['commentCount']),
      tags: Array.isArray(snippet['tags']) ? (snippet['tags'] as string[]) : [],
    };
  });
}

async function fetchChannels(
  ctx: ToolContext,
  auth: Auth,
  ids: string[],
): Promise<z.infer<typeof channelSchema>[]> {
  if (ids.length === 0) return [];

  const page = (await callYouTube(ctx, {
    path: '/channels',
    operation: 'channels.list',
    auth,
    query: { part: 'snippet,statistics,contentDetails', id: ids.join(','), maxResults: 50 },
  })) as ChannelPage;

  return (page.items ?? []).map((item) => {
    const snippet = item.snippet ?? {};
    const statistics = item.statistics ?? {};
    const id = item.id ?? '';
    return {
      channelId: id,
      title: String(snippet['title'] ?? ''),
      description: String(snippet['description'] ?? ''),
      publishedAt: String(snippet['publishedAt'] ?? ''),
      thumbnail: bestThumbnail(snippet['thumbnails']),
      url: `https://www.youtube.com/channel/${id}`,
      subscriberCount: toCount(statistics['subscriberCount']),
      videoCount: toCount(statistics['videoCount']),
      viewCount: toCount(statistics['viewCount']),
      uploadsPlaylistId: item.contentDetails?.relatedPlaylists?.uploads ?? '',
    };
  });
}

/** A search result carries a snippet but no statistics. */
function videoFromSnippet(
  id: string,
  item: { snippet?: Record<string, unknown> },
): z.infer<typeof videoSchema> {
  const snippet = item.snippet ?? {};
  return {
    videoId: id,
    title: String(snippet['title'] ?? ''),
    description: String(snippet['description'] ?? ''),
    channelId: String(snippet['channelId'] ?? ''),
    channelTitle: String(snippet['channelTitle'] ?? ''),
    publishedAt: String(snippet['publishedAt'] ?? ''),
    thumbnail: bestThumbnail(snippet['thumbnails']),
    url: `https://www.youtube.com/watch?v=${id}`,
    duration: 0,
    viewCount: null,
    likeCount: null,
    commentCount: null,
    tags: [],
  };
}

function require_(value: string | undefined, field: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new ToolPermanentError(`This operation needs "${field}".`);
  return trimmed;
}

/** YouTube wants RFC 3339, which is what a `datetime` control produces anyway. */
function toRfc3339(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}
