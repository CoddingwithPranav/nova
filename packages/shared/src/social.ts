import { z } from 'zod';

/**
 * Social publishing: what a publisher reports, what a stats reader reports, and
 * what the Performance page is served.
 *
 * A publisher's output carries a `published` object in exactly this shape, and
 * a stats reader's output carries `posts` in the shape below. The worker reads
 * both from a completed job and writes them to Postgres (docs/adr/0024) — the
 * tool never touches the database, and the database is where the history of
 * what was published has to live.
 */

export const SOCIAL_PLATFORMS = ['YOUTUBE', 'INSTAGRAM', 'FACEBOOK', 'TIKTOK'] as const;
export const socialPlatformSchema = z.enum(SOCIAL_PLATFORMS);
export type SocialPlatform = z.infer<typeof socialPlatformSchema>;

export const POST_KINDS = ['SHORT', 'VIDEO', 'REEL', 'POST'] as const;
export const postKindSchema = z.enum(POST_KINDS);
export type PostKind = z.infer<typeof postKindSchema>;

/** A tool's role in social publishing, declared on its definition. */
export const toolSocialConfigSchema = z.object({
  platform: socialPlatformSchema,
  role: z.enum(['publish', 'stats', 'delete']),
});
export type ToolSocialConfig = z.infer<typeof toolSocialConfigSchema>;

/**
 * The platform facts the dashboard needs in one place: the name, the brand
 * colour, the credential type, and which tools publish and read it.
 *
 * Colours are each platform's own published brand colour. Instagram's is a
 * gradient; `color` is the solid its brand guide gives for single-colour use,
 * and the one a chart line can carry.
 */
export const PLATFORMS: Record<
  SocialPlatform,
  {
    label: string;
    brand: 'youtube' | 'instagram' | 'facebook' | 'tiktok';
    color: string;
    /** For a fill that may carry more than one colour. */
    gradient: string;
    credentialType: string;
    publishTool: string;
    statsTool: string;
    /**
     * The tool that deletes a post from the platform, or null where the API has
     * none: Instagram deletes media only for apps on Facebook Login (this lab is
     * on Instagram Login), and TikTok's Content Posting API has no delete.
     */
    deleteTool: string | null;
    /** Where the operator deletes it by hand when there is no delete tool. */
    deleteByHand: string;
    /** What the platform calls a view, for the column header. */
    viewsLabel: string;
  }
> = {
  YOUTUBE: {
    label: 'YouTube',
    brand: 'youtube',
    color: '#FF0000',
    gradient: 'linear-gradient(135deg, #FF0000, #CC0000)',
    credentialType: 'google-youtube',
    publishTool: 'youtube.publish',
    statsTool: 'youtube.stats',
    deleteTool: 'youtube.delete',
    deleteByHand: 'YouTube Studio → Content',
    viewsLabel: 'Views',
  },
  INSTAGRAM: {
    label: 'Instagram',
    brand: 'instagram',
    color: '#E1306C',
    gradient: 'linear-gradient(45deg, #F58529, #DD2A7B 45%, #8134AF 75%, #515BD4)',
    credentialType: 'instagram',
    publishTool: 'instagram.publish',
    statsTool: 'instagram.stats',
    deleteTool: null,
    deleteByHand: 'the Instagram app: open the Reel → ⋯ → Delete',
    viewsLabel: 'Views',
  },
  FACEBOOK: {
    label: 'Facebook',
    brand: 'facebook',
    color: '#0866FF',
    gradient: 'linear-gradient(135deg, #0866FF, #0052D4)',
    credentialType: 'facebook-pages',
    publishTool: 'facebook.publish',
    statsTool: 'facebook.stats',
    deleteTool: 'facebook.delete',
    deleteByHand: 'the Page → Reels',
    viewsLabel: 'Plays',
  },
  TIKTOK: {
    label: 'TikTok',
    brand: 'tiktok',
    color: '#25F4EE',
    gradient: 'linear-gradient(135deg, #25F4EE, #FE2C55)',
    credentialType: 'tiktok',
    publishTool: 'tiktok.publish',
    statsTool: 'tiktok.stats',
    deleteTool: null,
    deleteByHand: 'the TikTok app: open the video → ⋯ → Delete',
    viewsLabel: 'Views',
  },
};

/**
 * Every way the lab can post to a platform, keyed by the channel credential's
 * type: the platform's own API (`google-youtube`, `facebook-pages`) and the
 * creator dashboard driven by the AI gateway (`youtube-studio`,
 * `facebook-studio`). A post's credential decides which tools read and delete
 * it - a Studio upload is read back through Studio, never the Data API.
 * `PLATFORMS[platform]` keeps the API route as its default.
 */
export interface PlatformRoute {
  platform: SocialPlatform;
  publishTool: string;
  statsTool: string;
  deleteTool: string | null;
}

export const PLATFORM_ROUTES: Record<string, PlatformRoute> = {
  ...Object.fromEntries(
    SOCIAL_PLATFORMS.map((platform) => [
      PLATFORMS[platform].credentialType,
      {
        platform,
        publishTool: PLATFORMS[platform].publishTool,
        statsTool: PLATFORMS[platform].statsTool,
        deleteTool: PLATFORMS[platform].deleteTool,
      },
    ]),
  ),
  'youtube-studio': {
    platform: 'YOUTUBE',
    publishTool: 'apiwrapper.youtube.upload',
    statsTool: 'apiwrapper.youtube.stats',
    deleteTool: 'apiwrapper.youtube.delete',
  },
  'facebook-studio': {
    platform: 'FACEBOOK',
    publishTool: 'apiwrapper.facebook.upload',
    statsTool: 'apiwrapper.facebook.stats',
    deleteTool: 'apiwrapper.facebook.delete',
  },
};

/**
 * Credential types the lab drives itself, by a signed-in browser, holding no
 * secret — as opposed to an official OAuth2 API credential. The Performance
 * page's Accounts sidebar scopes to these, since every channel the lab
 * actually operates day-to-day is one of them (`docs/browser-publishing.md`).
 */
export const GATEWAY_CREDENTIAL_TYPES: ReadonlySet<string> = new Set(['youtube-studio', 'facebook-studio']);

/** The route for a credential type, or null when it is not a channel. */
export function platformRouteFor(credentialType: string | null | undefined): PlatformRoute | null {
  return (credentialType && PLATFORM_ROUTES[credentialType]) || null;
}

/** The platform a credential type posts to, or null. */
export function platformOfCredential(credentialType: string | null | undefined): SocialPlatform | null {
  return platformRouteFor(credentialType)?.platform ?? null;
}

/**
 * What a publisher puts in its output as `published`.
 *
 * `credentialId` is the account it went to — the node's own input, echoed so
 * the worker need not know which field each tool calls its account.
 */
export const publishedPostSchema = z.object({
  platform: socialPlatformSchema,
  credentialId: z.string(),
  externalId: z.string().min(1),
  url: z.string().nullable(),
  title: z.string(),
  caption: z.string(),
  kind: postKindSchema,
  publishedAt: z.string(),
});
export type PublishedPostReport = z.infer<typeof publishedPostSchema>;

/**
 * What a delete tool puts in its output as `deleted`. `alreadyGone` is a post
 * the platform no longer had — deleted in the app first — which is the same
 * outcome, reported honestly.
 */
export const deletedPostSchema = z.object({
  platform: socialPlatformSchema,
  externalId: z.string().min(1),
  alreadyGone: z.boolean(),
});
export type DeletedPostReport = z.infer<typeof deletedPostSchema>;

/**
 * Where a delete reaches. `platform`: deleted from the real account — a delete
 * Job, where the platform's API has one. `lab`: forgotten by the lab only; the
 * post stays up on the platform.
 */
export const deleteScopeSchema = z.enum(['platform', 'lab']);
export type DeleteScope = z.infer<typeof deleteScopeSchema>;
/** "Clear performance data" — typed, so a stray click cannot do it. */
export const clearPerformanceSchema = z.object({ confirm: z.literal('DELETE') });

export const deletePostSchema = z.object({ scope: deleteScopeSchema });

/** What `POST /social/posts/:id/delete` answers. */
export const postDeletionSchema = z.object({
  /** `platform`: a delete Job was queued. `lab`: the lab forgot it; the post is still up. */
  mode: deleteScopeSchema,
  jobId: z.string().nullable(),
  message: z.string(),
});
export type PostDeletion = z.infer<typeof postDeletionSchema>;

/** A count, or null when the platform does not report it — never zero for "unknown". */
const count = z.number().int().nonnegative().nullable();

/** One post's numbers, as a stats reader reports them. */
export const postStatsSchema = z.object({
  externalId: z.string(),
  url: z.string().nullable(),
  title: z.string(),
  publishedAt: z.string().nullable(),
  views: count,
  likes: count,
  comments: count,
  shares: count,
  saves: count,
  reach: count,
  impressions: count,
  watchTimeSeconds: z.number().nonnegative().nullable(),
  avgViewSeconds: z.number().nonnegative().nullable(),
  followersGained: count,
  thumbnailUrl: z.string().nullable(),
  /** Anything else the platform said. */
  extra: z.record(z.string(), z.unknown()),
});
export type PostStats = z.infer<typeof postStatsSchema>;

/**
 * What the platform has done to a post, as far as a stats reader can tell.
 *
 * `LIVE` is the default and the usual case. `LOCKED` is YouTube forcing an
 * upload private (an unaudited API project). `REMOVED` is Meta taking the
 * post down, or someone deleting it in the app. `BLOCKED` is the app being
 * refused access to it — Meta's enforcement — with the post itself possibly
 * still up. A stats reader reports these in `extra.status`, never by
 * omitting the post: an omitted post looks exactly like one nobody asked for.
 */
export const POST_STATUSES = ['LIVE', 'LOCKED', 'REMOVED', 'BLOCKED', 'HIDDEN'] as const;
export const postStatusSchema = z.enum(POST_STATUSES);
export type PostStatus = z.infer<typeof postStatusSchema>;

/** How the Performance page words each standing; LIVE says nothing. */
export const POST_STATUS_LABELS: Record<Exclude<PostStatus, 'LIVE'>, { label: string; hint: string }> = {
  LOCKED: {
    label: 'Locked private',
    hint: 'The platform set it private against what was asked. On YouTube this is an API project that has not passed the compliance audit — apply, or make it public from Studio.',
  },
  REMOVED: {
    label: 'Removed',
    hint: 'The post is no longer on the platform — taken down by it, or deleted in the app.',
  },
  HIDDEN: {
    label: 'Hidden',
    hint: "Removed from the lab's history. The post is still on the platform.",
  },
  BLOCKED: {
    label: 'API blocked',
    hint: 'The platform refuses the app access to this post. On Meta this is an app restriction: open developers.facebook.com → Alerts / Required actions.',
  },
};

/** The stats row for a post the platform would not report on. Every number null. */
export function unavailablePost(
  externalId: string,
  status: Exclude<PostStatus, 'LIVE'>,
  note: string,
  url: string | null = null,
): PostStats {
  return {
    externalId,
    url,
    title: '',
    publishedAt: null,
    views: null,
    likes: null,
    comments: null,
    shares: null,
    saves: null,
    reach: null,
    impressions: null,
    watchTimeSeconds: null,
    avgViewSeconds: null,
    followersGained: null,
    thumbnailUrl: null,
    extra: { status, statusNote: note },
  };
}

/** The status a stats reader reported for a post, defaulting to live. */
export function postStatusOf(stats: Pick<PostStats, 'extra'>): PostStatus {
  const status = stats.extra['status'];
  return typeof status === 'string' && (POST_STATUSES as readonly string[]).includes(status)
    ? (status as PostStatus)
    : 'LIVE';
}

/** What a stats reader learned about the account itself, when it did. */
export const accountStatsSchema = z.object({
  followers: z.number().int().nonnegative().nullable(),
});
export type AccountStats = z.infer<typeof accountStatsSchema>;

export const GROWTH_METRICS = ['views', 'likes', 'comments', 'followers'] as const;
export type GrowthMetric = (typeof GROWTH_METRICS)[number];

/** The metrics a snapshot carries, in display order. */
export const POST_METRICS = [
  'views',
  'likes',
  'comments',
  'shares',
  'saves',
  'reach',
  'impressions',
  'watchTimeSeconds',
  'avgViewSeconds',
  'followersGained',
  // These three travel inside a stats reader's `extra`, never as a top-level
  // field — `postNumbers` (apps/worker/src/social-ingest.ts) reads them from
  // there. Listed here so they show on the Performance page like every other
  // metric, rather than needing their own path through the UI.
  'ctr',
  'averageViewPercent',
  'shortsViewedRate',
] as const;
export type PostMetric = (typeof POST_METRICS)[number];

export type PostNumbers = Record<PostMetric, number | null>;

export const EMPTY_NUMBERS: PostNumbers = {
  views: null,
  likes: null,
  comments: null,
  shares: null,
  saves: null,
  reach: null,
  impressions: null,
  watchTimeSeconds: null,
  avgViewSeconds: null,
  followersGained: null,
  ctr: null,
  averageViewPercent: null,
  shortsViewedRate: null,
};

/**
 * A stats reader's summary, written to be bound into an idea or LLM node's
 * prompt: which posts did best, and by how much. It states numbers and leaves
 * the interpretation to the model reading it.
 */
export function summarisePostStats(platform: SocialPlatform, posts: readonly PostStats[]): string {
  if (posts.length === 0) return `${PLATFORMS[platform].label}: no posts to report.`;
  const ranked = [...posts].sort((a, b) => (b.views ?? 0) - (a.views ?? 0));
  const views = ranked.map((post) => post.views ?? 0);
  const median = views[Math.floor(views.length / 2)] ?? 0;

  const lines = ranked.slice(0, 10).map((post, index) => {
    const parts = [
      `${post.views ?? '?'} views`,
      post.likes !== null ? `${post.likes} likes` : null,
      post.comments !== null ? `${post.comments} comments` : null,
      post.shares !== null ? `${post.shares} shares` : null,
      post.saves !== null ? `${post.saves} saves` : null,
      post.avgViewSeconds !== null ? `${post.avgViewSeconds.toFixed(1)}s average watch` : null,
    ].filter(Boolean);
    const ratio = median > 0 && post.views !== null ? ` (${(post.views / median).toFixed(1)}× median)` : '';
    return `${index + 1}. "${post.title || post.externalId}" — ${parts.join(', ')}${ratio}`;
  });

  return [
    `${PLATFORMS[platform].label} — ${posts.length} posts, median ${median} views. Best first:`,
    ...lines,
  ].join('\n');
}

// ─── What the Performance page is served ─────────────────────────────────────

export const performancePeriodSchema = z.coerce.number().int().refine((days) => [7, 28, 90, 365].includes(days), {
  message: 'period must be 7, 28, 90 or 365 days',
});

/**
 * One day's reading — what was *gained* that day for views/likes/comments,
 * and the level (not a gain) for followers, null before recording began.
 * Shared between a platform's own totals and one channel's own totals, so
 * `growthLines`/`channelGrowthLines` read the identical shape either way.
 */
export const dailyPointSchema = z.object({
  date: z.string(),
  views: z.number(),
  likes: z.number(),
  comments: z.number(),
  followers: z.number().nullable(),
});
export type DailyPoint = z.infer<typeof dailyPointSchema>;

export const platformTotalsSchema = z.object({
  platform: socialPlatformSchema,
  posts: z.number().int(),
  views: z.number(),
  likes: z.number(),
  comments: z.number(),
  shares: z.number(),
  saves: z.number(),
  /** The same totals over the period before, for the change arrow. */
  previous: z.object({ views: z.number(), likes: z.number(), comments: z.number(), shares: z.number() }),
  /** Per day across the period, oldest first. */
  daily: z.array(dailyPointSchema),
  /** The account's followers now, summed across its connected accounts, or null. */
  followers: z.number().nullable(),
});
export type PlatformTotals = z.infer<typeof platformTotalsSchema>;

export const postDtoSchema = z.object({
  id: z.string(),
  platform: socialPlatformSchema,
  externalId: z.string(),
  url: z.string().nullable(),
  title: z.string(),
  kind: postKindSchema,
  publishedAt: z.string(),
  credentialId: z.string().nullable(),
  accountLabel: z.string(),
  workflowRunId: z.string().nullable(),
  thumbnailArtifactId: z.string().nullable(),
  videoArtifactId: z.string().nullable(),
  thumbnailUrl: z.string().nullable(),
  lastStatsAt: z.string().nullable(),
  /** What the platform has done to it; `LIVE` unless a read said otherwise. */
  status: postStatusSchema,
  statusNote: z.string(),
  numbers: z.record(z.string(), z.number().nullable()),
  /** (likes + comments + shares + saves) / views, or null with no views. */
  engagementRate: z.number().nullable(),
});
export type PostDto = z.infer<typeof postDtoSchema>;

export const performanceOverviewSchema = z.object({
  days: z.number().int(),
  platforms: z.array(platformTotalsSchema),
  top: z.array(postDtoSchema),
  totalPosts: z.number().int(),
  lastRefreshedAt: z.string().nullable(),
});
export type PerformanceOverview = z.infer<typeof performanceOverviewSchema>;

export const postSnapshotDtoSchema = z.object({
  capturedAt: z.string(),
  numbers: z.record(z.string(), z.number().nullable()),
});

export const postDetailSchema = postDtoSchema.extend({
  caption: z.string(),
  snapshots: z.array(postSnapshotDtoSchema),
});
export type PostDetail = z.infer<typeof postDetailSchema>;

export const accountPerformanceSchema = z.object({
  credentialId: z.string().nullable(),
  platform: socialPlatformSchema,
  label: z.string(),
  avatarUrl: z.string().nullable(),
  /** The channel's public page (`channelUrl`), or null when the credential does not say where it is. */
  url: z.string().nullable(),
  posts: z.number().int(),
  views: z.number(),
  likes: z.number(),
  comments: z.number(),
  followers: z.number().nullable(),
});
export type AccountPerformance = z.infer<typeof accountPerformanceSchema>;

/**
 * One channel on the Channels scoreboard, over a chosen window.
 *
 * Comparison is *within a platform*, never across one: a YouTube view and a
 * TikTok view are not the same event, and a table that sorts them together
 * flatters whichever platform counts most loosely.
 */
export interface ChannelPerformance {
  credentialId: string;
  platform: SocialPlatform;
  label: string;
  handle: string | null;
  avatarUrl: string | null;
  /** The channel's public page (`channelUrl`), or null when the credential does not say where it is. */
  url: string | null;
  /** The gateway login (Firefox profile) that holds it — a gateway channel only — so Accounts can show each login's channels. */
  gatewayAccount: string | null;
  /** Operator-set grouping — "sabzi", "cartoon". Null when unset. */
  category: string | null;
  /** Whether the lab may currently post to it (Settings → Publishing). */
  enabled: boolean;
  /** Set when this channel is benched for a policy risk. Cleared only by the operator (`POST /credentials/:id/unban`). */
  banReason: string | null;

  posts: number;
  views: number;
  likes: number;
  comments: number;
  /** The channel's own middle post, which is what "typical" means here. Null under one post. */
  medianViews: number | null;
  followers: number | null;
  /** Change in followers across the window, when there are two readings to compare. */
  followersGained: number | null;
  /** Likes plus comments over views, as a fraction. Null without views. */
  engagementRate: number | null;

  /** Estimated net earnings over the window, in whole currency units. Null when never read. */
  estimatedRevenue: number | null;
  /** Revenue per thousand views, derived. Null without both numbers. */
  rpm: number | null;
  /**
   * Whether the platform reports this channel as monetised. `false` is a real
   * reading — YouTube refuses revenue for a channel outside the Partner
   * Program — and null means it was never asked.
   */
  monetized: boolean | null;

  /**
   * How this channel sits against the median of its own platform's cohort.
   *
   * `even` under `MIN_POSTS_TO_JUDGE` posts whatever the numbers say: calling
   * a channel with two posts a loser is noise, and the operator is being asked
   * to decide whether to drop it.
   */
  standing: 'ahead' | 'even' | 'behind';

  /** Per day across the window, oldest first — same shape a platform's own totals use, so one channel can be compared against another, not only against its platform's aggregate. */
  daily: DailyPoint[];

  /**
   * The channel's own growth goal (Settings → Growth), with `current` filled
   * in from the numbers already on this row. Null when no goal is set for
   * this credential. `current` is null only for `monetization`, where there
   * is no single number — `monetized` carries that instead.
   */
  goal: {
    metric: 'subscribers' | 'monetization' | 'views' | 'revenue';
    target: number;
    current: number | null;
    byDate: string;
  } | null;
}

/** Below this many posts in the window, a channel is never called ahead or behind. */
export const MIN_POSTS_TO_JUDGE = 5;

/**
 * How far from its cohort's median something has to be to be called a winner
 * or a loser — half again, or half.
 *
 * One scale for both readers, the episode scoring on the Growth panel and the
 * channel scoreboard. Two would mean an episode called a winner sitting on a
 * channel called behind, for the same ratio.
 */
export const WINNER_AT = 1.5;
export const LOSER_AT = 0.5;

export const channelListQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(28),
  platform: socialPlatformSchema.optional(),
  category: z.string().max(40).optional(),
});
export type ChannelListQuery = z.infer<typeof channelListQuerySchema>;

export const postListQuerySchema = z.object({
  platform: socialPlatformSchema.optional(),
  credentialId: z.string().optional(),
  sort: z.enum(['recent', 'views', 'likes', 'comments', 'engagement']).default('recent'),
  limit: z.coerce.number().int().min(1).max(200).default(60),
});
export type PostListQuery = z.infer<typeof postListQuerySchema>;

// ─── The growth loop (docs/growth-loop.md) ────────────────────────────────────

/** One episode on the Growth panel: what it tried and how it did against the channel's median. */
export interface GrowthEpisode {
  postId: string;
  platform: SocialPlatform;
  title: string;
  url: string | null;
  publishedAt: string;
  episode: number | null;
  experiment: string | null;
  hook: string | null;
  /** Views at 24 h when a snapshot had reached that far, else the latest. */
  views: number | null;
  /** `views` over the platform's median across the listed episodes; null with no median. */
  vsMedian: number | null;
  verdict: 'winner' | 'average' | 'loser' | 'too-young' | null;
  ageHours: number;
  /** Click-through rate on impressions, 0–1, when a deep read reported it. */
  ctr: number | null;
  /** Average percentage of the video watched, 0–1, when a deep read reported it. */
  averageViewPercent: number | null;
}

/** What `insights.learn` last wrote for a series — the lessons in force. */
export interface GrowthLessons {
  at: string;
  workflowRunId: string | null;
  brief: string;
  keep: string[];
  stop: string[];
  experiment: string;
  bestHourLocal: number | null;
  judged: number;
  winners: number;
  losers: number;
  source: 'model' | 'rules' | null;
}

export interface GrowthReport {
  series: string | null;
  /** Series the lab has lessons for, so the page can offer them. */
  seriesAvailable: string[];
  episodes: GrowthEpisode[];
  medians: Partial<Record<SocialPlatform, number>>;
  lessons: GrowthLessons | null;
  /** Every earlier lesson set, newest first, for the history strip. */
  lessonsHistory: GrowthLessons[];
  /** The latest trends brief the lab wrote, when a `trends.research` job has run. */
  trends: {
    at: string;
    brief: string;
    topics: string[];
    formats: string[];
    sounds: string[];
    /** Who wrote it from the sources: Gemini, or the raw signals when no model answered. */
    briefBy: 'gemini' | 'rules' | null;
    sourcesRead: string[];
    /** The sources that did not answer and why, so a thin brief is explained. */
    sourcesSkipped: Array<{ source: string; reason: string }>;
  } | null;
  /** Followers over time per platform, from the account snapshots. */
  followers: Array<{ platform: SocialPlatform; series: Array<{ at: string; followers: number }> }>;
  /** `insights.review-portfolio`'s latest run, when one has written to `portfolio:suggestions`. Proposals only — nothing here was applied automatically. */
  portfolio: {
    at: string;
    topics: Array<{ key: string; label: string; status: 'winning' | 'losing' | 'even' | 'tooYoung'; judged: number; winners: number; losers: number }>;
    proposals: Array<{ key: string; label: string; action: 'disable' | 'increase' | 'watch'; reason: string; from: string | null; to: string | null }>;
  } | null;
}

/** The latest `music.trending` result, for the Overview card — previews to listen to, never to publish. */
export interface TrendingMusic {
  readAt: string;
  storefront: string;
  licence: string;
  jobId: string;
  tracks: Array<{
    rank: number;
    title: string;
    artist: string;
    genre: string | null;
    link: string | null;
    artworkUrl: string | null;
    /** The stored preview's artifact id, or null when none was found. */
    previewArtifactId: string | null;
  }>;
}

/**
 * Where a channel lives on its platform, from what its credential already
 * holds: a gateway channel's `channelId` / `pageId`, an OAuth account's
 * `accountId` and `accountHandle`. A handle wins on YouTube and Instagram
 * because it is the address people share; a Facebook Page is addressed by id,
 * which never changes when the Page is renamed. Null rather than a guess —
 * TikTok's API names no username, so a TikTok link would be invented.
 */
export function channelUrl(platform: SocialPlatform, metadata: Record<string, string | undefined>): string | null {
  const handle = metadata['accountHandle']?.trim();
  switch (platform) {
    case 'YOUTUBE': {
      if (handle?.startsWith('@')) return `https://www.youtube.com/${handle}`;
      const id = metadata['channelId'] ?? metadata['accountId'];
      return id && /^UC[\w-]{22}$/.test(id) ? `https://www.youtube.com/channel/${id}` : null;
    }
    case 'FACEBOOK': {
      if (metadata['pageId'] && /^\d+$/.test(metadata['pageId'])) return `https://www.facebook.com/${metadata['pageId']}`;
      try {
        const pages = JSON.parse(metadata['pages'] ?? '[]') as Array<{ id?: string }>;
        return pages.length === 1 && pages[0]?.id ? `https://www.facebook.com/${pages[0].id}` : null;
      } catch {
        return null;
      }
    }
    case 'INSTAGRAM':
      return handle?.startsWith('@') ? `https://www.instagram.com/${handle.slice(1)}/` : null;
    default:
      return null;
  }
}

/** One figure on a channel's screen, labelled and formatted the same everywhere. */
export interface ChannelMetric {
  key: string;
  label: string;
  value: number | null;
  format: 'number' | 'percent' | 'duration' | 'hours' | 'money';
}

/**
 * Everything a channel's own screen shows (operator, 2026-10-18: "click on the
 * account and see all the useful details and graphs"): who it is, its latest
 * analytics read through the creator dashboard, its day-by-day series, and
 * its best and newest posts.
 */
export interface ChannelDetail {
  channel: ChannelPerformance;
  analytics: { readAt: string | null; days: number; metrics: ChannelMetric[] };
  topPosts: PostDto[];
  recentPosts: PostDto[];
}

const YOUTUBE_METRICS: Array<[string, string, ChannelMetric['format']]> = [
  ['views', 'Views', 'number'],
  ['watch_seconds', 'Watch time', 'hours'],
  ['subscribers_net', 'Subscribers gained (net)', 'number'],
  ['impressions', 'Impressions', 'number'],
  ['ctr', 'Click-through rate', 'percent'],
  ['average_view_seconds', 'Average view', 'duration'],
  ['average_view_percent', 'Average watched', 'percent'],
  ['shorts_feed_impressions', 'Shorts feed impressions', 'number'],
  ['shorts_viewed_rate', 'Viewed vs swiped away', 'percent'],
  ['unique_viewers', 'Unique viewers', 'number'],
  ['new_viewers', 'New viewers', 'number'],
  ['returning_viewers', 'Returning viewers', 'number'],
  ['likes', 'Likes', 'number'],
  ['comments', 'Comments', 'number'],
  ['shares', 'Shares', 'number'],
  ['earnings_usd', 'Estimated earnings', 'money'],
];

const FACEBOOK_METRICS: Array<[string, string, ChannelMetric['format']]> = [
  ['followers', 'Followers', 'number'],
  ['views', 'Views', 'number'],
  ['viewers', 'Viewers', 'number'],
  ['content_interactions', 'Content interactions', 'number'],
  ['visits', 'Page visits', 'number'],
  ['follows', 'New follows', 'number'],
  ['link_clicks', 'Link clicks', 'number'],
];

/**
 * A channel's analytics read (`apiwrapper.youtube.stats` / `apiwrapper.facebook.stats`
 * with `operation: channel` — YouTube Studio's headline, Business Suite's
 * Results totals) as labelled figures. A figure the read did not carry is
 * left out rather than shown as zero.
 */
export function channelMetrics(platform: SocialPlatform, read: Record<string, unknown> | null | undefined): ChannelMetric[] {
  if (!read) return [];
  const source = (platform === 'YOUTUBE' ? read['headline'] : read['totals']) as Record<string, unknown> | undefined;
  if (!source || typeof source !== 'object') return [];
  const table = platform === 'YOUTUBE' ? YOUTUBE_METRICS : FACEBOOK_METRICS;
  return table.flatMap(([key, label, format]) => {
    const raw = source[key];
    const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null;
    return value === null ? [] : [{ key, label, value, format }];
  });
}

/**
 * A channel's picture and details, changed on the platform itself from the
 * phone (docs/channels.md, Editing a channel): a YouTube channel through
 * Studio (`apiwrapper.youtube.channel`), a Facebook Page through its own
 * profile (`apiwrapper.facebook.profile`). A Page's name is not here — a
 * Page rename is Meta's review, from the Page's settings.
 */
export const channelProfileSchema = z
  .object({
    /** YouTube only — two changes in 14 days. */
    name: z.string().trim().min(1).max(100).optional(),
    /** YouTube only, without the @ — two changes in 14 days. */
    handle: z.string().trim().regex(/^[A-Za-z0-9._-]{3,30}$/, 'A handle is 3–30 letters, digits, dots, dashes or underscores').optional(),
    /** The channel description; a Page's bio, which Facebook caps at 255. */
    description: z.string().trim().max(1000).optional(),
    pictureArtifactId: z.string().min(1).max(64).optional(),
    bannerArtifactId: z.string().min(1).max(64).optional(),
  })
  .refine((profile) => Object.values(profile).some((value) => value !== undefined), { message: 'Change at least one thing' });
export type ChannelProfile = z.infer<typeof channelProfileSchema>;

/** What a suggestion is: the jobs drafting the text and the picture, to poll. */
export const channelProfileSuggestionSchema = z.object({ textJobId: z.string(), pictureJobId: z.string().nullable() });
export type ChannelProfileSuggestion = z.infer<typeof channelProfileSuggestionSchema>;

/** The suggested text, as `textJobId`'s answer carries it. */
export const suggestedChannelTextSchema = z.object({
  name: z.string().max(100),
  handle: z.string().max(30).optional(),
  description: z.string().max(1000),
});
export type SuggestedChannelText = z.infer<typeof suggestedChannelTextSchema>;

/** The longest Facebook Page bio. */
export const FACEBOOK_BIO_MAX = 255;

/**
 * The suggestion out of the text Job's answer: the first JSON object in it
 * that has a name, trimmed to what each platform accepts. Null when the model
 * answered something else — the form is then left as it was.
 */
export function parseSuggestedChannelText(text: string, platform: 'YOUTUBE' | 'FACEBOOK'): SuggestedChannelText | null {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text.slice(start, end + 1));
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      const record = parsed as Record<string, unknown>;
      const name = typeof record['name'] === 'string' ? record['name'].trim().slice(0, 100) : '';
      if (!name) continue;
      const handle = typeof record['handle'] === 'string' ? record['handle'].trim().replace(/^@/, '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 30) : '';
      const limit = platform === 'FACEBOOK' ? FACEBOOK_BIO_MAX : 1000;
      const description = typeof record['description'] === 'string' ? record['description'].trim().slice(0, limit) : '';
      return { name, ...(platform === 'YOUTUBE' && handle.length >= 3 ? { handle } : {}), description };
    }
  }
  return null;
}
