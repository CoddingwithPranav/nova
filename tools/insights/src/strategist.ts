import { z } from 'zod';
import { defineTool, ui, type AccountPerformance, type PostPerformance, type ToolContext } from '@homelab/tool-sdk';
import { toolResult, type GrowthGoal } from '@homelab/shared';
import { antigravityCredentialField } from '@homelab/antigravity';
import { reasonAboutGrowth } from './reasoning.js';

/**
 * Reads a channel or Page's own pace toward its operator-set goal —
 * subscribers, monetization, views or revenue — against the platform's real
 * numbers, and writes a weekly brief. Never applies anything itself: Phase
 * 1's channel optimiser, the posting-hour logic in `insights.learn`, and
 * `insights.review-portfolio` each read their own data independently; this
 * tool only says whether the channel is on pace, so those readings can be
 * weighed against "are we actually behind."
 *
 * The hard numbers are computed in plain arithmetic, before any model call —
 * a monetization threshold is a fact to get right even when the model never
 * answers. YouTube and Facebook earn monetization on different numbers
 * (YouTube's own Partner Program vs. Facebook's Content Monetization
 * program), so `platform` picks which thresholds apply; everything else
 * (subscriber/follower pace, the brief) is the same arithmetic either way,
 * since `ctx.performance` already reads both the same way.
 */

const DAY_MS = 24 * 3_600_000;

const PLATFORMS = ['YOUTUBE', 'FACEBOOK'] as const;
type GrowthPlatform = (typeof PLATFORMS)[number];

const inputSchema = z.object({
  platform: ui(z.enum(PLATFORMS).default('YOUTUBE').describe('Which platform this channel or Page is on — picks the right monetization thresholds.'), { control: 'select' }),
  // Not `credential(...)`: that control ties to one credential type, and this
  // tool reads either a `youtube-studio` channel or a `facebook-studio` Page
  // by the same plain id — bind it from the channel/Page node's own account.
  channelCredentialId: z.string().min(1).max(64).describe("The channel or Page's credential id."),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), { control: 'searchable-select', optionsSource: 'antigravity-models' }),
  credentialId: antigravityCredentialField,
});

const paceSchema = z.object({
  hasGoal: z.boolean(),
  goal: z.object({ metric: z.enum(['subscribers', 'monetization', 'views', 'revenue']), target: z.number(), byDate: z.string() }).nullable(),
  followersNow: z.number().nullable(),
  daysRemaining: z.number().nullable(),
  velocityPerDay: z.number().nullable(),
  velocityNeededPerDay: z.number().nullable(),
  status: z.enum(['no-goal', 'not-enough-data', 'ahead', 'on-pace', 'behind']),
  /** Watch hours over the window `ctx.performance.posts` was read for. */
  watchHours90d: z.number(),
  /** Total views over that same window — only meaningful for YouTube's Shorts-views alternative. */
  views90d: z.number(),
  monetizationEligible: z.boolean(),
  monetizationGapHours: z.number().nullable(),
  /** Null on Facebook — it has no views-based alternative to the watch-time threshold. */
  monetizationGapViews: z.number().nullable(),
});

const outputSchema = z.object({
  pace: paceSchema,
  brief: z.string(),
});

export type GrowthPace = z.infer<typeof paceSchema>;

/** Watch hours and views over the window the posts were read for. */
function windowTotals(posts: readonly PostPerformance[]): { watchHours: number; views: number } {
  let watchSeconds = 0;
  let views = 0;
  for (const post of posts) {
    watchSeconds += post.latest.watchTimeSeconds ?? 0;
    views += post.latest.views ?? 0;
  }
  return { watchHours: watchSeconds / 3600, views };
}

/** YouTube Partner Program thresholds for full ad-revenue monetization, checked 2026-10-09 against YouTube's own help pages. */
const YPP_SUBSCRIBERS = 1000;
const YPP_WATCH_HOURS = 4000;
const YPP_SHORTS_VIEWS = 10_000_000;

/** Facebook Content Monetization program thresholds, checked 2026-10-09 — 10,000 followers and 600,000 minutes (10,000 hours) viewed in the trailing 60 days. No views-based alternative, unlike YouTube's Shorts path. */
const FB_FOLLOWERS = 10_000;
const FB_WATCH_HOURS = 10_000;

function monetizationFor(platform: GrowthPlatform, followersNow: number | null, watchHours: number, views: number) {
  if (platform === 'FACEBOOK') {
    const eligible = followersNow !== null && followersNow >= FB_FOLLOWERS && watchHours >= FB_WATCH_HOURS;
    return {
      eligible,
      gapHours: eligible ? null : Math.max(0, Math.round((FB_WATCH_HOURS - watchHours) * 10) / 10),
      gapViews: null as number | null,
      followersNeeded: FB_FOLLOWERS,
    };
  }
  const eligible = followersNow !== null && followersNow >= YPP_SUBSCRIBERS && (watchHours >= YPP_WATCH_HOURS || views >= YPP_SHORTS_VIEWS);
  return {
    eligible,
    gapHours: eligible ? null : Math.max(0, Math.round((YPP_WATCH_HOURS - watchHours) * 10) / 10),
    gapViews: eligible ? null : Math.max(0, YPP_SHORTS_VIEWS - views),
    followersNeeded: YPP_SUBSCRIBERS,
  };
}

export function growthPace(options: { platform?: GrowthPlatform; goal: GrowthGoal | null; account: AccountPerformance; posts: readonly PostPerformance[]; now?: Date }): GrowthPace {
  const now = options.now ?? new Date();
  const platform = options.platform ?? 'YOUTUBE';
  const { watchHours, views } = windowTotals(options.posts);
  const followersNow = options.account.followersNow;
  const monetization = monetizationFor(platform, followersNow, watchHours, views);

  const base: Omit<GrowthPace, 'hasGoal' | 'goal' | 'daysRemaining' | 'velocityPerDay' | 'velocityNeededPerDay' | 'status'> = {
    followersNow,
    watchHours90d: Math.round(watchHours * 10) / 10,
    views90d: views,
    monetizationEligible: monetization.eligible,
    monetizationGapHours: monetization.gapHours,
    monetizationGapViews: monetization.gapViews,
  };

  if (!options.goal) {
    return { ...base, hasGoal: false, goal: null, daysRemaining: null, velocityPerDay: null, velocityNeededPerDay: null, status: 'no-goal' };
  }
  const goal = options.goal;
  const daysRemaining = Math.max(0, Math.ceil((Date.parse(goal.byDate) - now.getTime()) / DAY_MS));

  if (goal.metric !== 'subscribers' || followersNow === null || options.account.followersHistory.length < 2) {
    // Only the subscriber/follower metric has a velocity this tool can
    // compute today from what `ctx.performance.account` reads; the others
    // are reported (monetization above, views/revenue from the posts/account
    // readers) without a pace projection.
    return { ...base, hasGoal: true, goal: { metric: goal.metric, target: goal.target, byDate: goal.byDate }, daysRemaining, velocityPerDay: null, velocityNeededPerDay: null, status: 'not-enough-data' };
  }

  const history = options.account.followersHistory;
  const first = history[0]!;
  const last = history[history.length - 1]!;
  const spanDays = Math.max(1, (Date.parse(last.at) - Date.parse(first.at)) / DAY_MS);
  const velocityPerDay = first.count !== null && last.count !== null ? (last.count - first.count) / spanDays : null;
  const velocityNeededPerDay = daysRemaining > 0 ? (goal.target - followersNow) / daysRemaining : followersNow >= goal.target ? 0 : Number.POSITIVE_INFINITY;

  let status: GrowthPace['status'] = 'not-enough-data';
  if (velocityPerDay !== null && Number.isFinite(velocityNeededPerDay)) {
    status = followersNow >= goal.target ? 'ahead' : velocityPerDay >= velocityNeededPerDay ? 'on-pace' : 'behind';
  }

  return {
    ...base,
    hasGoal: true,
    goal: { metric: goal.metric, target: goal.target, byDate: goal.byDate },
    daysRemaining,
    velocityPerDay: velocityPerDay === null ? null : Math.round(velocityPerDay * 100) / 100,
    velocityNeededPerDay: Number.isFinite(velocityNeededPerDay) ? Math.round(velocityNeededPerDay * 100) / 100 : null,
    status,
  };
}

export function paceBrief(pace: GrowthPace, platform: GrowthPlatform = 'YOUTUBE'): string {
  const lines: string[] = [];
  const noun = platform === 'FACEBOOK' ? 'followers' : 'subscribers';
  if (!pace.hasGoal) {
    lines.push('No growth goal is set for this channel.');
  } else if (pace.status === 'not-enough-data') {
    lines.push(`Goal: ${pace.goal!.target} ${pace.goal!.metric} by ${pace.goal!.byDate} — not enough follower history yet to project a pace.`);
  } else {
    const verdict = pace.status === 'ahead' ? 'already past the target' : pace.status === 'on-pace' ? 'on pace' : 'behind pace';
    lines.push(
      `Goal: ${pace.goal!.target} ${noun} by ${pace.goal!.byDate} (${pace.daysRemaining} day(s) left) — ${verdict}. ` +
        `Gaining ${pace.velocityPerDay}/day; needs ${pace.velocityNeededPerDay}/day.`,
    );
  }
  if (platform === 'FACEBOOK') {
    if (pace.monetizationEligible) {
      lines.push(`Monetization: already eligible for Facebook's Content Monetization program (${FB_FOLLOWERS.toLocaleString()}+ followers and over the watch-time threshold).`);
    } else {
      lines.push(
        `Monetization: not yet eligible. Needs ${FB_FOLLOWERS.toLocaleString()} followers (has ${pace.followersNow ?? '?'}) and ${pace.monetizationGapHours} more watch hours, in the window read.`,
      );
    }
  } else if (pace.monetizationEligible) {
    lines.push('Monetization: already eligible for full ad revenue (1,000+ subscribers and over the watch-hours or Shorts-views threshold).');
  } else {
    lines.push(
      `Monetization: not yet eligible. Needs 1,000 subscribers (has ${pace.followersNow ?? '?'}) and either ${pace.monetizationGapHours} more watch hours or ${pace.monetizationGapViews?.toLocaleString()} more Shorts views, in the window read.`,
    );
  }
  return lines.join('\n');
}

async function strategise(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  await ctx.reportProgress(10, 'Reading the goal and the channel\'s own numbers');
  const growthSettings = ctx.settings?.growth ? await ctx.settings.growth() : null;
  const goal = growthSettings?.goals.find((entry) => entry.credentialId === input.channelCredentialId) ?? null;

  const account = await ctx.performance.account(input.channelCredentialId, 90);
  const posts = await ctx.performance.posts({ credentialIds: [input.channelCredentialId], sinceDays: 90, limit: 200 });
  const pace = growthPace({ platform: input.platform, goal, account, posts });

  await ctx.reportProgress(60, 'Writing the weekly brief');
  let brief = paceBrief(pace, input.platform);
  try {
    const result = await reasonAboutGrowth(ctx, {
      prompt: [
        `Turn these facts about one ${input.platform === 'FACEBOOK' ? 'Facebook Page' : 'YouTube channel'}'s growth into a short, plain-language weekly note for the operator — at most 4 sentences, no bullet points, no restating numbers that are not here.`,
        brief,
        'Say clearly whether action is needed this week, and if so what kind (post more often, change posting time, improve thumbnails/titles) — without inventing numbers not given above.',
      ].join('\n\n'),
      model: input.model,
      credentialId: input.credentialId,
      webSearch: false,
    });
    if (result.text.trim()) brief = result.text.trim();
  } catch (cause) {
    ctx.logger.warn(`Could not ask the model to phrase the weekly brief (${(cause as Error).message}); using the plain figures`);
  }

  await ctx.memory.append(`growth-goal:${input.channelCredentialId}`, { pace: pace as unknown as Record<string, unknown>, brief });
  await ctx.reportProgress(100, 'Ready');
  return toolResult({ pace, brief });
}

export const insightsGrowthStrategistTool = defineTool({
  id: 'insights.growth-strategist',
  name: 'Growth Strategist',
  version: '1.1.0',
  description:
    "Reads a YouTube channel's or Facebook Page's own pace against its goal and its real monetization thresholds (YouTube Partner Program or Facebook Content Monetization), and writes a weekly brief. Never changes anything — a planner, not an actor.",
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 6 * 60_000,
  retry: { attempts: 2, backoffMs: 15_000 },
  idempotent: false,
  resources: { pool: 'antigravity' },
  node: { icon: 'Target', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => strategise(input, ctx),
});
