import { z } from 'zod';
import {
  artifactIdOf,
  credential,
  defineTool,
  FailureCode,
  fileReference,
  ToolCancelledError,
  ToolPermanentError,
  ToolTransientError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import { deletedPostSchema, postStatsSchema, publishedPostSchema, toolResult } from '@homelab/shared';
import {
  artifactAsDataUri,
  gatewayFailureOf,
  gatewayRequest,
  resolveGateway,
  submitOrResume,
  type Gateway,
} from '@homelab/gateway-providers';
import { gatewayCredentialField, mediaFor } from './common.js';

/**
 * Posting through the creator dashboards themselves - YouTube Studio and Meta
 * Business Suite - driven by the gateway under the operator's own sign-in.
 *
 * The other door to the same platforms is the API (`tools/youtube`,
 * `tools/meta`); a channel's credential type says which door it uses, and its
 * posts are read and deleted through the same one (`PLATFORM_ROUTES`). Every
 * write is a gateway job: submitted once (its id saved to the checkpoint
 * before anything else, ADR 0023), polled, and read back by the gateway before
 * it reports. A gateway that restarted mid-post answers 404 for the job; the
 * retry resubmits, and the gateway returns the post it already made instead
 * of posting twice (it checks the channel for the same title or caption in
 * the last two hours).
 */

type Wrapper = 'youtube' | 'facebook';

/**
 * The shapes ids take, checked before any reaches a gateway path. An id is
 * interpolated into `/v1/videos/{id}` and friends, and the request carries
 * the gateway's API key - so `../admin/...` in a video id would reach another
 * route with it. Every id is also URL-encoded where it is used.
 */
const VIDEO_ID = /^[\w-]{11}$/;
const CHANNEL_ID = /^UC[\w-]{22}$/;
const FACEBOOK_ID = /^\d{1,25}$/;

function checkedId(value: string, shape: RegExp, what: string): string {
  if (!shape.test(value)) {
    throw new ToolPermanentError(`"${value.slice(0, 40)}" is not a ${what}.`, undefined, { remediation: `Give a real ${what}.` });
  }
  return encodeURIComponent(value);
}

/** A gateway write job as `/v1/jobs/{id}` reports it (`core.upload_jobs` on the gateway). */
interface WriteJob {
  id: string;
  kind: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  stage: string;
  result: Record<string, unknown> | null;
  error: { code?: string; message?: string; step?: string | null; debug?: string[] } | null;
  waiting_for: string | null;
}

interface Channel {
  account: string;
  target: string;
  name: string | null;
}

async function channelOf(ctx: ToolContext, credentialId: string, wrapper: Wrapper): Promise<Channel> {
  const type = wrapper === 'youtube' ? 'youtube-studio' : 'facebook-studio';
  const values = await ctx.credentials.get(credentialId, type);
  const account = values['gatewayAccount'];
  const target = wrapper === 'youtube' ? values['channelId'] : values['pageId'];
  if (!account || !target) {
    throw new ToolPermanentError(`That ${wrapper === 'youtube' ? 'channel' : 'Page'} credential is incomplete.`, undefined, {
      remediation: 'Recreate it from Settings → Gateway → Add channels, which fills the gateway account and the id.',
    });
  }
  checkedId(target, wrapper === 'youtube' ? CHANNEL_ID : FACEBOOK_ID, wrapper === 'youtube' ? 'YouTube channel id' : 'Facebook Page id');
  return { account, target, name: (wrapper === 'youtube' ? values['channelTitle'] : values['pageName']) || null };
}

function failureOf(job: WriteJob, label: string): Error {
  const error = job.error ?? {};
  const where = error.step ? ` at "${error.step}"` : '';
  const message = `${label} failed${where}: ${error.message ?? 'no reason given'}`;
  const evidence = error.debug?.length ? ` Evidence on the gateway: ${error.debug.join(', ')}` : '';
  switch (error.code) {
    case 'signed_out':
      return new ToolTransientError(message, undefined, {
        code: FailureCode.SIGNED_OUT,
        remediation: 'Sign the account in again from Settings → Gateway; the job resumes on its own.',
      });
    case 'rate_limited':
      return new ToolTransientError(message, undefined, {
        code: FailureCode.RATE_LIMITED,
        retryAfterMs: 3_600_000,
        remediation: 'The channel reached its daily posts (the gateway\'s pacing or the site\'s own limit). It is retried later.',
      });
    case 'browser':
    case 'busy':
    case 'no_account':
      // The gateway's browser could not take the post (it did not open, or no
      // slot): an outage, not this post's fault, so it parks with its attempt
      // given back. WildVista's upload spent both attempts on "YouTube Studio
      // did not open" on a busy night (2026-10-19). A resubmit is deduped by
      // the gateway (same title within two hours).
      return new ToolTransientError(message, undefined, {
        code: FailureCode.UPSTREAM_DOWN,
        remediation: `The gateway's browser was unavailable; the post waits and goes when it is.${evidence}`,
      });
    case 'timeout':
      return new ToolTransientError(message, undefined, { remediation: `The gateway's browser was unavailable.${evidence}` });
    case 'wrong_channel':
      return new ToolPermanentError(message, undefined, {
        remediation: 'The signed-in account does not manage this channel. Check the credential, or sign the right account in.',
      });
    case 'not_implemented':
      return new ToolPermanentError(message, undefined, {
        remediation: 'This needs a live discovery pass against a real account before the gateway can drive it — see docs/browser-publishing.md.',
      });
    default:
      return new ToolPermanentError(message, undefined, {
        remediation: `The site may have changed a control the gateway drives.${evidence}`,
      });
  }
}

/** Wait for a write job to settle, answering its outcome as the result or an error. */
export async function settle(
  ctx: ToolContext,
  gateway: Gateway,
  wrapper: Wrapper,
  jobId: string,
  label: string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastStage = '';
  for (;;) {
    if (ctx.signal.aborted) throw new ToolCancelledError(`${label} was cancelled while the gateway was working.`);
    if (Date.now() > deadline) {
      // Not a verdict: the job is still the gateway's and the checkpoint has
      // its id, so the next attempt picks it up rather than posting again.
      throw new ToolTransientError(`${label} was still running on the gateway after ${Math.round(timeoutMs / 60_000)} minutes.`);
    }
    let job: WriteJob;
    try {
      job = (await gatewayRequest<WriteJob>(ctx, gateway, { wrapper, path: `/v1/jobs/${encodeURIComponent(jobId)}?wait=25`, timeoutMs: 45_000 })).data;
    } catch (cause) {
      // The client's 404 message reads "The gateway has no …", never the
      // number - matching '404' in it meant this never ran (nova, 2026-10-18).
      if (gatewayFailureOf(cause)?.status === 404) {
        // The gateway restarted and lost the job. Forget it, and the retry
        // submits again - the gateway's own dedupe returns a post it made.
        // A restart is an outage, not this post's fault: parked, its attempt
        // given back (ADR 0028). Three deploys in one night on nova spent
        // every attempt of five approved posts, which then failed for good.
        await ctx.checkpoint.save({});
        throw new ToolTransientError(`${label}: the gateway lost job ${jobId} (it restarted).`, cause, {
          code: FailureCode.UPSTREAM_DOWN,
        });
      }
      throw cause;
    }
    if (job.stage && job.stage !== lastStage) {
      lastStage = job.stage;
      await ctx.reportProgress(job.status === 'running' ? 50 : 20, `${label}: ${job.waiting_for ?? job.stage}`);
    }
    if (job.status === 'completed') return job.result ?? {};
    if (job.status === 'failed' || job.status === 'cancelled') throw failureOf(job, label);
  }
}

async function gatewayFor(ctx: ToolContext, credentialId: string | undefined): Promise<Gateway> {
  return resolveGateway(ctx, credentialId);
}

const commaList = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

// ── YouTube Studio ─────────────────────────────────────────────────────────

const youtubeChannel = credential('youtube-studio', { label: 'YouTube channel' });
const optionalBool = (describe: string) => z.boolean().optional().describe(describe);

const youtubeUploadInput = z.object({
  account: youtubeChannel,
  credentialId: gatewayCredentialField,
  video: fileReference({ kinds: ['VIDEO'], describe: 'The video file' }),
  title: z.string().min(1).max(100).describe('Video title — YouTube allows 100 characters'),
  description: ui(z.string().max(5000).optional().describe('Description — 5,000 characters'), { control: 'textarea' }),
  tags: z.string().max(500).optional().describe('Comma-separated tags'),
  thumbnail: fileReference({ kinds: ['IMAGE'], label: 'Thumbnail', describe: 'Custom thumbnail (the channel must be phone-verified)' }).optional(),
  playlists: z.string().optional().describe('Comma-separated playlist names; a missing one is created'),
  privacy: ui(z.enum(['private', 'unlisted', 'public']).describe('Who can see it'), { control: 'select' }),
  publishAt: z.string().datetime({ offset: true }).optional().describe('Schedule: publish at this time instead (ISO 8601)'),
  draft: z.boolean().optional().describe('Fill everything, then leave it as a draft'),
  madeForKids: z.boolean().describe('Audience: made for kids'),
  syntheticMedia: optionalBool("AI use — realistic altered or synthetic content (YouTube's disclosure)"),
  ageRestricted: optionalBool('Restrict to viewers over 18'),
  paidPromotion: optionalBool('Includes paid promotion'),
  category: ui(z.string().optional().describe('Category as Studio names it'), {
    control: 'select',
    options: [
      'Film & Animation', 'Autos & Vehicles', 'Music', 'Pets & Animals', 'Sports', 'Travel & Events', 'Gaming',
      'People & Blogs', 'Comedy', 'Entertainment', 'News & Politics', 'Howto & Style', 'Education',
      'Science & Technology', 'Nonprofits & Activism',
    ].map((value) => ({ value, label: value })),
  }),
  language: z.string().optional().describe('Video language as Studio names it, e.g. English, Hindi'),
  license: ui(z.enum(['standard', 'creative_commons']).optional().describe('License'), { control: 'select' }),
  embeddable: optionalBool('Allow embedding'),
  notifySubscribers: optionalBool('Publish to subscriptions feed and notify subscribers'),
  shortsRemixing: ui(z.enum(['video_and_audio', 'audio_only']).optional().describe('Shorts remixing'), { control: 'select' }),
  comments: ui(z.enum(['on', 'paused', 'off']).optional().describe('Comments'), { control: 'select' }),
  commentModeration: ui(z.enum(['none', 'basic', 'strict', 'hold_all']).optional().describe('Comment moderation'), { control: 'select' }),
  commentSort: ui(z.enum(['top', 'newest']).optional().describe('Sort comments by'), { control: 'select' }),
  showLikes: optionalBool('Show how many viewers like this video'),
  autoChapters: optionalBool('Allow automatic chapters'),
  autoPlaces: optionalBool('Allow automatic places'),
  autoConcepts: optionalBool('Allow automatic concepts'),
  recordingDate: z.string().optional().describe('Recording date (ISO)'),
  location: z.string().optional().describe('Video location'),
});

const youtubeUploadOutput = z.object({
  videoId: z.string(),
  url: z.string(),
  status: z.string().nullable(),
  effectivePrivacy: z.enum(['private', 'unlisted', 'public']).nullable(),
  isShort: z.boolean(),
  checks: z.record(z.string(), z.unknown()),
  warnings: z.array(z.string()),
  deduplicated: z.boolean(),
  published: publishedPostSchema,
});

export const youtubeStudioUploadTool = defineTool({
  id: 'apiwrapper.youtube.upload',
  name: 'YouTube Studio Upload',
  version: '1.0.0',
  description: 'Upload through YouTube Studio as you, with every Details and Visibility setting, and read it back.',
  category: 'publishing',
  inputSchema: youtubeUploadInput,
  outputSchema: youtubeUploadOutput,
  timeoutMs: 3 * 3_600_000,
  // The gateway resumes a submitted job and dedupes a resubmission, so a
  // second attempt cannot make a second video.
  retry: { attempts: 2, backoffMs: 60_000 },
  idempotent: false,
  resources: { pool: 'api-wrapper', lane: 'youtube' },
  node: { icon: 'Youtube', brand: 'youtube' },
  social: { platform: 'YOUTUBE', role: 'publish' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const channel = await channelOf(ctx, input.account, 'youtube');
    const gateway = await gatewayFor(ctx, input.credentialId);
    const videoId = artifactIdOf(input.video);
    if (!videoId) throw new ToolPermanentError('The video input is not a file reference.', undefined, { remediation: 'Bind it to the video a previous node produced.' });
    const thumbnailId = input.thumbnail ? artifactIdOf(input.thumbnail) : null;
    const body: Record<string, unknown> = {
      account: channel.account,
      channel_id: channel.target,
      video: await mediaFor(ctx, videoId),
      title: input.title,
      description: input.description,
      tags: commaList(input.tags),
      playlists: commaList(input.playlists),
      visibility: input.publishAt ? 'scheduled' : input.privacy,
      publish_at: input.publishAt,
      draft: input.draft ?? false,
      made_for_kids: input.madeForKids,
      altered_content: input.syntheticMedia,
      age_restricted: input.ageRestricted,
      paid_promotion: input.paidPromotion,
      category: input.category,
      language: input.language,
      license: input.license,
      embeddable: input.embeddable,
      notify_subscribers: input.notifySubscribers,
      shorts_remixing: input.shortsRemixing,
      comments: input.comments,
      comment_moderation: input.commentModeration,
      comment_sort: input.commentSort,
      show_likes: input.showLikes,
      auto_chapters: input.autoChapters,
      auto_places: input.autoPlaces,
      auto_concepts: input.autoConcepts,
      recording_date: input.recordingDate,
      location: input.location,
      ...(thumbnailId ? { thumbnail: await artifactAsDataUri(ctx, thumbnailId) } : {}),
    };
    const submitted = await submitOrResume(ctx, gateway, { wrapper: 'youtube', path: '/v1/uploads', body, label: 'YouTube Studio upload' });
    const result = await settle(ctx, gateway, 'youtube', submitted.jobId, 'YouTube Studio upload', 3 * 3_600_000);
    const video = (result['video'] ?? {}) as Record<string, unknown>;
    const id = String(result['video_id']);
    const isShort = Boolean(video['is_short']);
    const url = String(video['url'] ?? `https://www.youtube.com/${isShort ? 'shorts/' : 'watch?v='}${id}`);
    const read = (video['privacy'] as 'private' | 'unlisted' | 'public' | null | undefined) ?? null;
    // Studio lists a just-published video as private for a while: eleven of
    // twelve uploads read back "private" and were recorded "locked private by
    // the platform" while every one of them played publicly (2026-10-19). A
    // draft is refused by the gateway now, so a private reading on a public
    // upload is that lag - unknown here; the stats pass records the truth.
    const privacy = read === 'private' && input.privacy !== 'private' && !input.publishAt ? null : read;
    return toolResult({
      videoId: id,
      url,
      status: (video['status'] as string | null) ?? null,
      effectivePrivacy: privacy,
      isShort,
      checks: (video['checks'] as Record<string, unknown>) ?? {},
      warnings: (result['warnings'] as string[]) ?? [],
      deduplicated: Boolean(result['deduplicated']),
      published: {
        platform: 'YOUTUBE' as const,
        credentialId: input.account,
        externalId: id,
        url,
        title: input.title,
        caption: input.description ?? '',
        kind: isShort ? ('SHORT' as const) : ('VIDEO' as const),
        publishedAt: new Date().toISOString(),
      },
    });
  },
});

const youtubeEditInput = youtubeUploadInput
  .omit({ video: true, draft: true })
  .partial()
  .extend({
    account: youtubeChannel,
    credentialId: gatewayCredentialField,
    videoId: z.string().regex(VIDEO_ID, 'A YouTube video id is 11 characters').describe('The video to change'),
  });

export const youtubeStudioEditTool = defineTool({
  id: 'apiwrapper.youtube.edit',
  name: 'YouTube Studio Edit',
  version: '1.0.0',
  description: 'Change any detail of an existing video through Studio — title, description, thumbnail, visibility, every setting — and read it back.',
  category: 'publishing',
  inputSchema: youtubeEditInput,
  outputSchema: z.object({ videoId: z.string(), video: z.record(z.string(), z.unknown()), warnings: z.array(z.string()) }),
  timeoutMs: 30 * 60_000,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'api-wrapper', lane: 'youtube' },
  node: { icon: 'Youtube', brand: 'youtube' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const channel = await channelOf(ctx, input.account, 'youtube');
    const gateway = await gatewayFor(ctx, input.credentialId);
    const thumbnailId = input.thumbnail ? artifactIdOf(input.thumbnail) : null;
    const body: Record<string, unknown> = {
      channel_id: channel.target,
      account: channel.account,
      title: input.title,
      description: input.description,
      tags: input.tags === undefined ? undefined : commaList(input.tags),
      playlists: input.playlists === undefined ? undefined : commaList(input.playlists),
      visibility: input.publishAt ? 'scheduled' : input.privacy,
      publish_at: input.publishAt,
      made_for_kids: input.madeForKids,
      altered_content: input.syntheticMedia,
      age_restricted: input.ageRestricted,
      paid_promotion: input.paidPromotion,
      category: input.category,
      language: input.language,
      license: input.license,
      embeddable: input.embeddable,
      notify_subscribers: input.notifySubscribers,
      shorts_remixing: input.shortsRemixing,
      comments: input.comments,
      comment_moderation: input.commentModeration,
      comment_sort: input.commentSort,
      show_likes: input.showLikes,
      ...(thumbnailId ? { thumbnail: await artifactAsDataUri(ctx, thumbnailId) } : {}),
    };
    const job = (
      await gatewayRequest<WriteJob>(ctx, gateway, { wrapper: 'youtube', path: `/v1/videos/${checkedId(input.videoId, VIDEO_ID, 'YouTube video id')}`, method: 'PATCH', body })
    ).data;
    const result = await settle(ctx, gateway, 'youtube', job.id, 'YouTube Studio edit', 30 * 60_000);
    return toolResult({
      videoId: input.videoId,
      video: (result['video'] as Record<string, unknown>) ?? {},
      warnings: (result['warnings'] as string[]) ?? [],
    });
  },
});

const statsInput = z.object({
  account: z.string().describe('The channel credential'),
  credentialId: gatewayCredentialField,
  operation: z.enum(['posts', 'recent', 'channel']).default('posts').describe('Which posts, or the whole channel'),
  videoIds: z.array(z.string()).default([]).describe('Post ids, for operation "posts"'),
  limit: z.number().int().min(1).max(50).default(20),
  deep: z.boolean().default(false).describe("Also read each post's full analytics (reach, CTR, retention, traffic, audience, comments) - minutes of browser time"),
  days: z.number().int().min(1).max(3650).default(28),
});

const statsOutput = z.object({
  posts: z.array(postStatsSchema),
  account: z.object({
    followers: z.number().nullable(),
    /**
     * The channel's own standing, when the gateway reports one — a strike or
     * termination the operator must know about before anything else
     * publishes to it. Omitted (not merely null) until the gateway's Studio
     * wrapper actually reads this off a real session: Studio's dashboard
     * call here is a metrics query, not the strikes/standing screen, so
     * nothing populates this yet. Wiring it up needs a captured response
     * from that screen first (CLAUDE.md: "test a parser against a captured
     * response"), not a guessed selector.
     */
    channelStatus: z.enum(['ok', 'strike', 'terminated']).optional(),
  }),
  channel: z.record(z.string(), z.unknown()).nullable(),
});

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function whole(value: unknown): number | null {
  const n = num(value);
  return n === null ? null : Math.max(0, Math.round(n));
}
/** A Studio percentage (0–100) as a fraction (0–1), the convention every rate in this lab already uses. */
export function frac(value: unknown): number | null {
  const n = num(value);
  return n === null ? null : n / 100;
}

/**
 * Rows of one `analytics.tables` entry, keyed down to just the one dimension
 * and metric this caller wants — `flatten_analytics` (gateway/studio.py)
 * returns every breakdown Studio sent, generically, under `source`/`rows`.
 */
export function tableRows(
  analytics: Record<string, unknown> | null,
  source: string,
  dimension: string,
  metric: string,
): Array<{ dimension: unknown; value: number | null }> {
  const tables = analytics?.['tables'];
  if (!Array.isArray(tables)) return [];
  const table = tables.find((entry) => typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>)['source'] === source) as
    | { rows?: Array<Record<string, unknown>> }
    | undefined;
  if (!table?.rows?.length) return [];
  return table.rows.map((row) => ({ dimension: row[dimension] ?? null, value: num(row[metric]) }));
}

export const youtubeStudioStatsTool = defineTool({
  id: 'apiwrapper.youtube.stats',
  name: 'YouTube Studio Stats',
  version: '1.0.0',
  description: "Every number Studio keeps — views, impressions, CTR, retention, traffic, audience, comments — per video or for the channel.",
  category: 'publishing',
  inputSchema: statsInput.extend({ account: credential('youtube-studio', { label: 'YouTube channel' }) }),
  outputSchema: statsOutput,
  timeoutMs: 60 * 60_000,
  retry: { attempts: 3, backoffMs: 60_000 },
  idempotent: true,
  resources: { pool: 'api-wrapper', lane: 'youtube' },
  node: { icon: 'Youtube', brand: 'youtube' },
  social: { platform: 'YOUTUBE', role: 'stats' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const channel = await channelOf(ctx, input.account, 'youtube');
    const gateway = await gatewayFor(ctx, input.credentialId);
    const call = <T>(path: string) => gatewayRequest<T>(ctx, gateway, { wrapper: 'youtube', path, timeoutMs: 15 * 60_000 }).then((r) => r.data);
    const base = `account=${encodeURIComponent(channel.account)}&channel_id=${encodeURIComponent(channel.target)}`;
    if (input.operation === 'channel') {
      const analytics = await call<Record<string, unknown>>(`/v1/channels/${encodeURIComponent(channel.target)}/analytics?account=${encodeURIComponent(channel.account)}&days=${input.days}`);
      return toolResult({ posts: [], account: { followers: null }, channel: analytics });
    }
    const listed = await call<{ videos: Record<string, unknown>[]; missing: string[] }>(
      input.operation === 'recent' || input.videoIds.length === 0
        ? `/v1/videos?${base}&limit=${input.limit}`
        : `/v1/videos?${base}&ids=${input.videoIds.map((id) => checkedId(id, VIDEO_ID, 'YouTube video id')).join(',')}`,
    );
    const posts = [];
    for (const [index, video] of listed.videos.entries()) {
      const id = checkedId(String(video['video_id']), VIDEO_ID, 'YouTube video id');
      let analytics: Record<string, unknown> | null = null;
      if (input.deep && index < 15) {
        await ctx.reportProgress(10 + Math.round((80 * index) / Math.max(1, listed.videos.length)), `Analytics for ${id}`);
        analytics = await call<Record<string, unknown>>(`/v1/videos/${id}/analytics?${base}&days=${input.days}`).catch((cause: Error) => ({ error: cause.message }));
      }
      const headline = ((analytics?.['headline'] ?? {}) as Record<string, unknown>);
      const watch = num(headline['watch_seconds']);
      // Studio fetches these breakdowns on every deep read already — this
      // just stops dropping them on the floor. Traffic source is the one
      // dimension a subscriber-growth read needs and nothing surfaced
      // before: a video can be "doing well" on every other number while its
      // views are all Shorts-feed swipes that never convert to a subscriber.
      const hourOfWeek = tableRows(analytics, 'analytics/BY_HOUR_OF_WEEK', 'HOUR_OF_WEEK', 'EXTERNAL_VIEWS');
      const trafficSources = tableRows(analytics, 'analytics/BY_TRAFFIC_SOURCE', 'TRAFFIC_SOURCE_TYPE', 'EXTERNAL_VIEWS');
      posts.push({
        externalId: id,
        url: (video['url'] as string | null) ?? null,
        title: String(video['title'] ?? ''),
        publishedAt: video['published_at'] ? new Date(Number(video['published_at']) * 1000).toISOString() : null,
        views: whole(headline['views'] ?? video['views']),
        likes: whole(headline['likes'] ?? video['likes']),
        comments: whole(headline['comments'] ?? video['comments']),
        shares: whole(headline['shares']),
        saves: null,
        reach: whole(headline['unique_viewers']),
        impressions: whole(headline['impressions'] ?? headline['shorts_feed_impressions']),
        watchTimeSeconds: watch,
        avgViewSeconds: num(headline['average_view_seconds']),
        followersGained: whole(headline['subscribers_gained']),
        thumbnailUrl: (video['thumbnail_url'] as string | null) ?? null,
        extra: {
          status: video['failed'] ? 'BLOCKED' : (video['checks'] as Record<string, unknown> | undefined)?.['restricted'] ? 'LOCKED' : 'LIVE',
          privacyStatus: video['privacy'],
          studio: video,
          // Studio reports these as 0–100 (fixtures show 53.04, 1.44, 60 —
          // never 0.5304) — rescaled to 0–1 here, once, so every reader of
          // `extra` (the insights scorer, the dashboard's `percent()`) can
          // treat them exactly like `likeRate`/`watchedShare`, which already are.
          ctr: frac(headline['ctr']),
          shortsViewedRate: frac(headline['shorts_viewed_rate']),
          averageViewPercent: frac(headline['average_view_percent']),
          ...(hourOfWeek.length ? { hourOfWeek } : {}),
          ...(trafficSources.length ? { trafficSources } : {}),
          analytics,
        },
      });
    }
    for (const id of listed.missing) {
      posts.push({
        externalId: id, url: null, title: '', publishedAt: null, views: null, likes: null, comments: null, shares: null,
        saves: null, reach: null, impressions: null, watchTimeSeconds: null, avgViewSeconds: null, followersGained: null,
        thumbnailUrl: null, extra: { status: 'REMOVED' },
      });
    }
    return toolResult({ posts, account: { followers: null }, channel: null });
  },
});

export const youtubeStudioDeleteTool = defineTool({
  id: 'apiwrapper.youtube.delete',
  name: 'YouTube Studio Delete',
  version: '1.0.0',
  description: 'Delete a video, Short or draft forever through Studio, and confirm it is gone.',
  category: 'publishing',
  inputSchema: z.object({ account: youtubeChannel, credentialId: gatewayCredentialField, videoId: z.string().regex(VIDEO_ID, 'A YouTube video id is 11 characters') }),
  outputSchema: z.object({ deleted: deletedPostSchema }),
  timeoutMs: 30 * 60_000,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'api-wrapper', lane: 'youtube' },
  node: { icon: 'Youtube', brand: 'youtube' },
  social: { platform: 'YOUTUBE', role: 'delete' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const channel = await channelOf(ctx, input.account, 'youtube');
    const gateway = await gatewayFor(ctx, input.credentialId);
    const job = (
      await gatewayRequest<WriteJob>(ctx, gateway, {
        wrapper: 'youtube',
        path: `/v1/videos/${checkedId(input.videoId, VIDEO_ID, 'YouTube video id')}?account=${encodeURIComponent(channel.account)}&channel_id=${encodeURIComponent(channel.target)}`,
        method: 'DELETE',
      })
    ).data;
    const result = await settle(ctx, gateway, 'youtube', job.id, 'YouTube Studio delete', 30 * 60_000);
    return toolResult({ deleted: { platform: 'YOUTUBE' as const, externalId: input.videoId, alreadyGone: Boolean(result['already_gone']) } });
  },
});

// ── Meta Business Suite ────────────────────────────────────────────────────

const facebookPage = credential('facebook-studio', { label: 'Facebook Page' });

const facebookUploadInput = z.object({
  account: facebookPage,
  credentialId: gatewayCredentialField,
  video: fileReference({ kinds: ['VIDEO'], describe: 'The video file' }),
  description: ui(z.string().max(63_206).optional().describe('Caption, hashtags included'), { control: 'textarea' }),
  title: z.string().max(255).optional().describe('Reel title'),
  scheduleAt: z.string().datetime({ offset: true }).optional().describe('Publish at this time instead of now (ISO 8601)'),
  draft: z.boolean().optional().describe('Save as a draft instead of publishing'),
  remix: ui(z.enum(['allow', 'audio_only', 'off']).optional().describe('Remixing and use of the original audio'), { control: 'select' }),
  audience: ui(z.enum(['public', 'restricted']).optional().describe('Who can see this'), { control: 'select' }),
  shareToStory: optionalBool("Also share to the Page's Story"),
  captions: optionalBool('Auto-generated closed captions'),
  embeddable: optionalBool('Allow embedding'),
  allowOtherPages: optionalBool('Allow other Pages to post'),
  tracking: optionalBool('Tracking'),
  aiLabel: optionalBool("Ask for Meta's AI label (Business Suite has no control for it; reported as a warning)"),
});

export const facebookSuiteUploadTool = defineTool({
  id: 'apiwrapper.facebook.upload',
  name: 'Facebook Reel (Business Suite)',
  version: '1.0.0',
  description: 'Post a Reel to a Page through Meta Business Suite as you — now, scheduled or as a draft — with every Share option, and read it back.',
  category: 'publishing',
  inputSchema: facebookUploadInput,
  outputSchema: z.object({
    postId: z.string(),
    state: z.string(),
    url: z.string().nullable(),
    warnings: z.array(z.string()),
    deduplicated: z.boolean(),
    published: publishedPostSchema,
  }),
  timeoutMs: 2 * 3_600_000,
  retry: { attempts: 2, backoffMs: 60_000 },
  idempotent: false,
  resources: { pool: 'api-wrapper', lane: 'facebook' },
  node: { icon: 'Facebook', brand: 'facebook' },
  social: { platform: 'FACEBOOK', role: 'publish' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    if (input.draft && input.scheduleAt) {
      throw new ToolPermanentError('A Reel is either a draft or scheduled, not both.', undefined, { remediation: 'Clear one of the two.' });
    }
    const page = await channelOf(ctx, input.account, 'facebook');
    const gateway = await gatewayFor(ctx, input.credentialId);
    const videoId = artifactIdOf(input.video);
    if (!videoId) throw new ToolPermanentError('The video input is not a file reference.', undefined, { remediation: 'Bind it to the video a previous node produced.' });
    const body: Record<string, unknown> = {
      account: page.account,
      page_id: page.target,
      video: await mediaFor(ctx, videoId),
      description: input.description,
      title: input.title,
      schedule_at: input.scheduleAt,
      draft: input.draft ?? false,
      remix: input.remix,
      audience: input.audience,
      share_to_story: input.shareToStory,
      captions: input.captions,
      embeddable: input.embeddable,
      allow_other_pages: input.allowOtherPages,
      tracking: input.tracking,
      ai_label: input.aiLabel,
    };
    const submitted = await submitOrResume(ctx, gateway, { wrapper: 'facebook', path: '/v1/reels', body, label: 'Business Suite Reel' });
    const result = await settle(ctx, gateway, 'facebook', submitted.jobId, 'Business Suite Reel', 2 * 3_600_000);
    const post = (result['post'] ?? {}) as Record<string, unknown>;
    const postId = String(result['post_id'] ?? post['post_id']);
    const url = (post['url'] as string | null) ?? null;
    return toolResult({
      postId,
      state: String(result['state'] ?? (input.draft ? 'drafts' : input.scheduleAt ? 'scheduled' : 'published')),
      url,
      warnings: (result['warnings'] as string[]) ?? [],
      deduplicated: Boolean(result['deduplicated']),
      published: {
        platform: 'FACEBOOK' as const,
        credentialId: input.account,
        externalId: postId,
        url,
        title: input.title ?? (input.description ?? '').split('\n')[0]!.replace(/#\S+/g, '').trim().slice(0, 100),
        caption: input.description ?? '',
        kind: 'REEL' as const,
        publishedAt: input.scheduleAt ?? new Date().toISOString(),
      },
    });
  },
});

export const facebookSuiteStatsTool = defineTool({
  id: 'apiwrapper.facebook.stats',
  name: 'Facebook Stats (Business Suite)',
  version: '1.0.0',
  description: "Every number Business Suite keeps per Reel — reach, views, viewers, follows, reactions, comments, shares, saves, watch time — or the Page's insights.",
  category: 'publishing',
  inputSchema: statsInput.extend({ account: credential('facebook-studio', { label: 'Facebook Page' }) }),
  outputSchema: statsOutput,
  timeoutMs: 30 * 60_000,
  retry: { attempts: 3, backoffMs: 60_000 },
  idempotent: true,
  resources: { pool: 'api-wrapper', lane: 'facebook' },
  node: { icon: 'Facebook', brand: 'facebook' },
  social: { platform: 'FACEBOOK', role: 'stats' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const page = await channelOf(ctx, input.account, 'facebook');
    const gateway = await gatewayFor(ctx, input.credentialId);
    const call = <T>(path: string) => gatewayRequest<T>(ctx, gateway, { wrapper: 'facebook', path, timeoutMs: 15 * 60_000 }).then((r) => r.data);
    const account = encodeURIComponent(page.account);
    if (input.operation === 'channel') {
      const insights = await call<Record<string, unknown>>(`/v1/pages/${encodeURIComponent(page.target)}/insights?account=${account}&days=${input.days}`);
      return toolResult({ posts: [], account: { followers: null }, channel: insights });
    }
    const { posts: listed } = await call<{ posts: Record<string, unknown>[] }>(`/v1/posts?account=${account}&page_id=${encodeURIComponent(page.target)}&state=published&limit=100`);
    const wanted = input.operation === 'recent' || input.videoIds.length === 0 ? null : new Set(input.videoIds);
    const posts = [];
    const seen = new Set<string>();
    for (const post of listed) {
      const id = String(post['post_id']);
      if (wanted && !wanted.has(id)) continue;
      seen.add(id);
      const metrics = (post['metrics'] ?? {}) as Record<string, unknown>;
      const watchMs = num(metrics['watch_ms']);
      const averageMs = num(metrics['average_watch_ms']);
      posts.push({
        externalId: id,
        url: (post['url'] as string | null) ?? null,
        title: String(post['description'] ?? '').split('\n')[0]!.slice(0, 100),
        publishedAt: post['created_at'] ? new Date(Number(post['created_at']) * 1000).toISOString() : null,
        views: whole(metrics['views']),
        likes: whole(metrics['reactions']),
        comments: whole(metrics['comments']),
        shares: whole(metrics['shares']),
        saves: whole(metrics['saves']),
        reach: whole(metrics['reach']),
        impressions: null,
        watchTimeSeconds: watchMs === null ? null : watchMs / 1000,
        avgViewSeconds: averageMs === null ? null : averageMs / 1000,
        followersGained: whole(metrics['follows']),
        thumbnailUrl: null,
        extra: { status: 'LIVE', suite: post, viewers: metrics['viewers'] ?? null, threeSecondViews: metrics['three_second_views'] ?? null, interactions: metrics['interactions'] ?? null },
      });
      if (posts.length >= (wanted ? wanted.size : input.limit)) break;
    }
    for (const id of wanted ?? []) {
      if (seen.has(id)) continue;
      posts.push({
        externalId: id, url: null, title: '', publishedAt: null, views: null, likes: null, comments: null, shares: null,
        saves: null, reach: null, impressions: null, watchTimeSeconds: null, avgViewSeconds: null, followersGained: null,
        thumbnailUrl: null, extra: { status: 'REMOVED' },
      });
    }
    return toolResult({ posts, account: { followers: null }, channel: null });
  },
});

export const facebookSuiteDeleteTool = defineTool({
  id: 'apiwrapper.facebook.delete',
  name: 'Facebook Delete (Business Suite)',
  version: '1.0.0',
  description: 'Delete a published or scheduled Reel through Business Suite, and confirm it is gone.',
  category: 'publishing',
  inputSchema: z.object({ account: facebookPage, credentialId: gatewayCredentialField, postId: z.string().regex(FACEBOOK_ID, 'A Facebook post id is digits') }),
  outputSchema: z.object({ deleted: deletedPostSchema }),
  timeoutMs: 30 * 60_000,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'api-wrapper', lane: 'facebook' },
  node: { icon: 'Facebook', brand: 'facebook' },
  social: { platform: 'FACEBOOK', role: 'delete' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const page = await channelOf(ctx, input.account, 'facebook');
    const gateway = await gatewayFor(ctx, input.credentialId);
    const job = (
      await gatewayRequest<WriteJob>(ctx, gateway, {
        wrapper: 'facebook',
        path: `/v1/posts/${checkedId(input.postId, FACEBOOK_ID, 'Facebook post id')}?account=${encodeURIComponent(page.account)}&page_id=${encodeURIComponent(page.target)}`,
        method: 'DELETE',
      })
    ).data;
    const result = await settle(ctx, gateway, 'facebook', job.id, 'Business Suite delete', 30 * 60_000);
    return toolResult({ deleted: { platform: 'FACEBOOK' as const, externalId: input.postId, alreadyGone: Boolean(result['already_gone']) } });
  },
});

export const youtubeStudioChannelTool = defineTool({
  id: 'apiwrapper.youtube.channel',
  name: 'YouTube Channel Settings',
  version: '1.0.0',
  description:
    "Read or change a channel's profile through Studio — name, handle, description, contact email, banner, picture, watermark — to tune a channel that is not getting reach.",
  category: 'publishing',
  inputSchema: z.object({
    account: youtubeChannel,
    credentialId: gatewayCredentialField,
    operation: ui(z.enum(['read', 'update']).default('read').describe('Read the profile, or change it'), { control: 'select' }),
    name: z.string().min(1).max(100).optional().describe('Channel name — YouTube allows two changes in 14 days'),
    handle: z.string().min(3).max(30).optional().describe('Handle, without the @ — two changes in 14 days'),
    description: ui(z.string().max(1000).optional().describe('Channel description'), { control: 'textarea' }),
    email: z.string().max(254).optional().describe('Business contact email'),
    banner: fileReference({ kinds: ['IMAGE'], label: 'Banner', describe: 'Banner image, 2048×1152 or larger' }).optional(),
    picture: fileReference({ kinds: ['IMAGE'], label: 'Profile picture', describe: 'Profile picture, 98×98 or larger' }).optional(),
    watermark: fileReference({ kinds: ['IMAGE'], label: 'Watermark', describe: 'Video watermark, 150×150' }).optional(),
  }),
  outputSchema: z.object({ settings: z.record(z.string(), z.unknown()), before: z.record(z.string(), z.unknown()).nullable(), warnings: z.array(z.string()) }),
  timeoutMs: 30 * 60_000,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'api-wrapper', lane: 'youtube' },
  node: { icon: 'Youtube', brand: 'youtube' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const channel = await channelOf(ctx, input.account, 'youtube');
    const gateway = await gatewayFor(ctx, input.credentialId);
    if (input.operation === 'read') {
      const settings = (
        await gatewayRequest<Record<string, unknown>>(ctx, gateway, {
          wrapper: 'youtube',
          path: `/v1/channels/${encodeURIComponent(channel.target)}/settings?account=${encodeURIComponent(channel.account)}`,
          timeoutMs: 5 * 60_000,
        })
      ).data;
      return toolResult({ settings, before: null, warnings: [] });
    }
    const image = async (reference: unknown) => {
      const id = reference ? artifactIdOf(reference) : null;
      return id ? artifactAsDataUri(ctx, id) : undefined;
    };
    const body: Record<string, unknown> = {
      account: channel.account,
      name: input.name,
      handle: input.handle,
      description: input.description,
      email: input.email,
      banner: await image(input.banner),
      picture: await image(input.picture),
      watermark: await image(input.watermark),
    };
    const job = (
      await gatewayRequest<WriteJob>(ctx, gateway, { wrapper: 'youtube', path: `/v1/channels/${encodeURIComponent(channel.target)}/settings`, method: 'PATCH', body })
    ).data;
    const result = await settle(ctx, gateway, 'youtube', job.id, 'Channel settings', 30 * 60_000);
    return toolResult({
      settings: (result['settings'] as Record<string, unknown>) ?? {},
      before: (result['before'] as Record<string, unknown>) ?? null,
      warnings: (result['warnings'] as string[]) ?? [],
    });
  },
});

/**
 * A Page's bio, profile picture and cover photo, set on the Page's own
 * profile as the Page (`PATCH /facebook/v1/pages/{id}/profile`). Its name is
 * not here: a Page rename is Meta's review, from the Page's own settings.
 */
export const facebookSuiteProfileTool = defineTool({
  id: 'apiwrapper.facebook.profile',
  name: 'Facebook Page Profile',
  version: '1.0.0',
  description: "Change a Facebook Page's bio, profile picture and cover photo through the Page's own profile, as the Page.",
  category: 'publishing',
  inputSchema: z.object({
    account: facebookPage,
    credentialId: gatewayCredentialField,
    bio: ui(z.string().max(255).optional().describe("The Page's bio (Intro) — 255 characters"), { control: 'textarea' }),
    picture: fileReference({ kinds: ['IMAGE'], label: 'Profile picture', describe: 'Profile picture, 180×180 or larger' }).optional(),
    cover: fileReference({ kinds: ['IMAGE'], label: 'Cover photo', describe: 'Cover photo, 851×315 or larger' }).optional(),
  }),
  outputSchema: z.object({ updated: z.array(z.string()), warnings: z.array(z.string()) }),
  timeoutMs: 30 * 60_000,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'api-wrapper', lane: 'facebook' },
  node: { icon: 'Facebook', brand: 'facebook' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    if (input.bio === undefined && !input.picture && !input.cover) {
      throw new ToolPermanentError('Nothing to change: give a bio, a profile picture or a cover photo.');
    }
    const page = await channelOf(ctx, input.account, 'facebook');
    const gateway = await gatewayFor(ctx, input.credentialId);
    const image = async (reference: unknown) => {
      const id = reference ? artifactIdOf(reference) : null;
      return id ? artifactAsDataUri(ctx, id) : undefined;
    };
    const body = { account: page.account, bio: input.bio, picture: await image(input.picture), cover: await image(input.cover) };
    const job = (
      await gatewayRequest<WriteJob>(ctx, gateway, { wrapper: 'facebook', path: `/v1/pages/${encodeURIComponent(page.target)}/profile`, method: 'PATCH', body })
    ).data;
    const result = await settle(ctx, gateway, 'facebook', job.id, 'Page profile', 30 * 60_000);
    const updated = Array.isArray(result['updated']) ? (result['updated'] as unknown[]).map(String) : [];
    return toolResult({ updated, warnings: Array.isArray(result['warnings']) ? (result['warnings'] as unknown[]).map(String) : [] });
  },
});

/**
 * YouTube's native title/thumbnail A/B testing — excludes Shorts,
 * made-for-kids videos and private videos (YouTube's own eligibility list),
 * so it only ever applies to the lab's long-form templates. Driving the
 * actual Studio screen needs a live discovery pass (`NotBuiltYetError`,
 * `docs/browser-publishing.md`) — the route, pacing and this node are real so
 * that pass is the only thing left once an account is available.
 */
export const youtubeStudioTestTool = defineTool({
  id: 'apiwrapper.youtube.test',
  name: 'YouTube Test & Compare',
  version: '1.0.0',
  description:
    "Runs Studio's native title/thumbnail A/B test on one video, and reads back its progress or winner. Not available for Shorts, made-for-kids or private videos — YouTube's own eligibility rule, not a limit this adds.",
  category: 'publishing',
  inputSchema: z.object({
    account: youtubeChannel,
    credentialId: gatewayCredentialField,
    operation: ui(z.enum(['create', 'status']).default('create').describe('Start a test, or read one already running'), { control: 'select' }),
    videoId: z.string().regex(VIDEO_ID, 'A YouTube video id is 11 characters'),
    testId: z.string().max(64).optional().describe('From a previous "create" — required for "status"'),
    variants: z
      .array(z.object({ title: z.string().max(100).optional(), thumbnail: fileReference({ kinds: ['IMAGE'] }).optional() }))
      .min(2)
      .max(3)
      .optional()
      .describe('2 or 3 title/thumbnail combinations to compare — required for "create"'),
  }),
  outputSchema: z.object({ testId: z.string().nullable(), status: z.string().nullable(), winner: z.record(z.string(), z.unknown()).nullable() }),
  timeoutMs: 30 * 60_000,
  retry: { attempts: 1, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'api-wrapper', lane: 'youtube' },
  node: { icon: 'FlaskConical', brand: 'youtube' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const channel = await channelOf(ctx, input.account, 'youtube');
    const gateway = await gatewayFor(ctx, input.credentialId);
    if (input.operation === 'status') {
      if (!input.testId) throw new ToolPermanentError('"status" needs the testId a previous "create" returned.');
      const result = (
        await gatewayRequest<Record<string, unknown>>(ctx, gateway, {
          wrapper: 'youtube',
          path: `/v1/videos/${encodeURIComponent(input.videoId)}/tests/${encodeURIComponent(input.testId)}?channel_id=${encodeURIComponent(channel.target)}&account=${encodeURIComponent(channel.account)}`,
          timeoutMs: 60_000,
        })
      ).data;
      return toolResult({
        testId: input.testId,
        status: typeof result['status'] === 'string' ? (result['status'] as string) : null,
        winner: (result['winner'] as Record<string, unknown>) ?? null,
      });
    }
    if (!input.variants) throw new ToolPermanentError('"create" needs 2 or 3 variants to compare.');
    const image = async (reference: unknown) => {
      const id = reference ? artifactIdOf(reference) : null;
      return id ? artifactAsDataUri(ctx, id) : undefined;
    };
    const variants = await Promise.all(input.variants.map(async (variant) => ({ title: variant.title, thumbnail: await image(variant.thumbnail) })));
    const job = (
      await gatewayRequest<WriteJob>(ctx, gateway, {
        wrapper: 'youtube',
        path: `/v1/videos/${encodeURIComponent(input.videoId)}/tests`,
        method: 'POST',
        body: { account: channel.account, channel_id: channel.target, variants },
      })
    ).data;
    const result = await settle(ctx, gateway, 'youtube', job.id, 'Test & compare', 30 * 60_000);
    return toolResult({
      testId: typeof result['test_id'] === 'string' ? (result['test_id'] as string) : null,
      status: typeof result['status'] === 'string' ? (result['status'] as string) : null,
      winner: null,
    });
  },
});

/**
 * Reading, replying to, pinning and hearting a video's comments.
 *
 * `reply` always goes through an approval gate at the workflow level
 * (operator's decision, growth-engine plan 2026-10-09): repetitive automated
 * replies are exactly what YouTube's spam policy flags, so a workflow drafts
 * each reply and only applies it on a yes. `pin`/`heart` add no new text and
 * are fully reversible, so a workflow may call them directly.
 *
 * `reply` and `heart` are proven live (2026-10-09) against the channel-wide
 * Comments Inbox, not the per-video comments screen — `commentId` only needs
 * to be a real id `list` returned; it is matched by position in the inbox's
 * own order, since nothing in the DOM carries the id itself. `pin` still
 * raises `NotBuiltYetError`: Studio's Comments Inbox has no Pin action at
 * all (confirmed live), and the per-video comments screen it would need
 * answered "No comments found" on every video tried.
 */
export const youtubeStudioCommentsTool = defineTool({
  id: 'apiwrapper.youtube.comments',
  name: 'YouTube Comments',
  version: '1.0.0',
  description:
    "Reads a video's comments, or replies to, pins or hearts one. A reply should always sit behind an approval gate in the graph — never post one unreviewed.",
  category: 'publishing',
  inputSchema: z.object({
    account: youtubeChannel,
    credentialId: gatewayCredentialField,
    operation: ui(z.enum(['list', 'reply', 'pin', 'heart']).default('list'), { control: 'select' }),
    videoId: z.string().regex(VIDEO_ID, 'A YouTube video id is 11 characters'),
    commentId: z.string().max(64).optional().describe('Required for reply, pin and heart'),
    text: ui(z.string().max(10_000).optional().describe('Required for reply'), { control: 'textarea' }),
  }),
  outputSchema: z.object({
    comments: z.array(z.object({ id: z.string(), text: z.string().nullable(), author: z.string().nullable(), likes: z.number().nullable(), published: z.string().nullable(), replies: z.number().nullable() })),
  }),
  timeoutMs: 30 * 60_000,
  retry: { attempts: 1, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'api-wrapper', lane: 'youtube' },
  node: { icon: 'MessageCircle', brand: 'youtube' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const channel = await channelOf(ctx, input.account, 'youtube');
    const gateway = await gatewayFor(ctx, input.credentialId);
    if (input.operation === 'list') {
      const analytics = (
        await gatewayRequest<Record<string, unknown>>(ctx, gateway, {
          wrapper: 'youtube',
          path: `/v1/videos/${encodeURIComponent(input.videoId)}/analytics?account=${encodeURIComponent(channel.account)}&channel_id=${encodeURIComponent(channel.target)}&days=28`,
          timeoutMs: 15 * 60_000,
        })
      ).data;
      const comments = Array.isArray(analytics['comments']) ? (analytics['comments'] as Record<string, unknown>[]) : [];
      return toolResult({
        comments: comments.map((comment) => ({
          id: String(comment['id'] ?? ''),
          text: typeof comment['text'] === 'string' ? comment['text'] : null,
          author: typeof comment['author'] === 'string' ? comment['author'] : null,
          likes: typeof comment['likes'] === 'number' ? comment['likes'] : null,
          published: typeof comment['published'] === 'string' ? comment['published'] : null,
          replies: typeof comment['replies'] === 'number' ? comment['replies'] : null,
        })),
      });
    }
    if (!input.commentId) throw new ToolPermanentError(`"${input.operation}" needs a commentId.`);
    const path =
      input.operation === 'reply'
        ? `/v1/videos/${encodeURIComponent(input.videoId)}/comments/${encodeURIComponent(input.commentId)}/reply`
        : `/v1/videos/${encodeURIComponent(input.videoId)}/comments/${encodeURIComponent(input.commentId)}/${input.operation}`;
    const body =
      input.operation === 'reply'
        ? (() => {
            if (!input.text) throw new ToolPermanentError('"reply" needs the text to post.');
            return { account: channel.account, channel_id: channel.target, text: input.text };
          })()
        : undefined;
    const job = (
      await gatewayRequest<WriteJob>(ctx, gateway, {
        wrapper: 'youtube',
        path: body ? path : `${path}?channel_id=${encodeURIComponent(channel.target)}&account=${encodeURIComponent(channel.account)}`,
        method: 'POST',
        ...(body ? { body } : {}),
      })
    ).data;
    await settle(ctx, gateway, 'youtube', job.id, `Comment ${input.operation}`, 30 * 60_000);
    return toolResult({ comments: [] });
  },
});
