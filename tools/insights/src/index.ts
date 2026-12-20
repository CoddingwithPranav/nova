import { z } from 'zod';
import { defineTool, ui, type ToolContext } from '@homelab/tool-sdk';
import { SOCIAL_PLATFORMS, toolResult } from '@homelab/shared';
import { antigravityCredentialField, extractJsonBy } from '@homelab/antigravity';
import { briefFrom, lessonsFromScoreboard, scorePosts, type Lessons, type Scoreboard } from './score.js';
import { reasonAboutGrowth } from './reasoning.js';

export * from './score.js';
export * from './reasoning.js';
export * from './channel-optimise.js';
export * from './portfolio.js';
export * from './strategist.js';
export * from './apply-growth-plan.js';
export * from './diagnose-channel.js';
export * from './describe-video.js';
export * from './rate-video.js';
export * from './content-policy-review.js';
export * from './draft-comment-reply.js';

/**
 * What worked, what did not, and the one thing to try next — read from the
 * lab's own published posts (docs/adr/0031).
 *
 * The first node of a learning pipeline. It scores every post old enough to
 * judge against the channel's own median, asks Gemini to turn the scoreboard
 * into lessons, and returns a brief the idea node binds. It never fails the
 * episode: with no posts yet it says so, and if the model does not answer
 * the lessons come from the numbers alone. What it learned is remembered
 * under `learnings:<series>` so the Growth panel can show the lessons
 * changing episode by episode.
 */

const inputSchema = z.object({
  series: z
    .string()
    .max(80)
    .optional()
    .describe('Only posts from runs of this series — "Sabzi Squad". Empty judges every post the lab published.'),
  platforms: ui(
    z
      .array(z.enum(SOCIAL_PLATFORMS))
      .optional()
      .describe('Which platforms to learn from. Empty is all of them; YouTube alone is the usual choice for a YouTube channel.'),
    { control: 'multi-select', options: SOCIAL_PLATFORMS.map((value) => ({ value, label: value.charAt(0) + value.slice(1).toLowerCase() })) },
  ),
  lookbackDays: z.number().int().min(1).max(365).default(30).describe('How far back to look.'),
  minAgeHours: z
    .number()
    .int()
    .min(1)
    .max(168)
    .default(24)
    .describe('Only judge posts at least this old — a post an hour old has not had its chance yet.'),
  timeZone: z.string().max(60).default('Asia/Kolkata').describe('The timezone the best posting hour is reported in.'),
  model: ui(
    z
      .string()
      .min(1)
      .optional()
      .describe('Leave empty for the account default. Model ids are not a stable contract.'),
    { control: 'searchable-select', optionsSource: 'antigravity-models' },
  ),
  credentialId: antigravityCredentialField,
});

const scoredPostSchema = z.object({
  postId: z.string(),
  platform: z.string(),
  title: z.string(),
  url: z.string().nullable(),
  publishedAt: z.string(),
  ageHours: z.number(),
  views: z.number(),
  vsMedian: z.number(),
  viewsPerHour: z.number(),
  likeRate: z.number().nullable(),
  commentRate: z.number().nullable(),
  watchedShare: z.number().nullable(),
  hourLocal: z.number(),
  verdict: z.enum(['winner', 'average', 'loser']),
  hook: z.string().nullable(),
  experiment: z.string().nullable(),
  episode: z.number().nullable(),
});

const outputSchema = z.object({
  /** The lessons as one text, under 1500 characters — bind into idea.generate's `learnings`. */
  brief: z.string(),
  lessons: z.object({
    keep: z.array(z.string()),
    stop: z.array(z.string()),
    experiment: z.string(),
    bestHourLocal: z.number().nullable(),
    titleRule: z.string(),
    hookRule: z.string(),
  }),
  /** Every judged post, best first. */
  scoreboard: z.array(scoredPostSchema),
  /** The one thing the next episode should try. */
  experiment: z.string(),
  /** How many posts were judged, and how many were too young. */
  judged: z.number(),
  tooYoung: z.number(),
  /** Where the lessons came from: the model, or the numbers alone. */
  source: z.enum(['model', 'rules']),
});

async function learn(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  await ctx.reportProgress(10, 'Reading the published posts');
  const posts = await ctx.performance.posts({
    ...(input.series ? { series: input.series } : {}),
    ...(input.platforms?.length ? { platforms: input.platforms } : {}),
    sinceDays: input.lookbackDays,
    limit: 100,
  });
  const board = scorePosts(posts, { minAgeHours: input.minAgeHours, timeZone: input.timeZone });
  ctx.logger.info(`Scored ${board.posts.length} post(s): ${board.winners.length} winner(s), ${board.losers.length} loser(s), ${board.tooYoung} too young`);

  let lessons = lessonsFromScoreboard(board);
  let source: 'model' | 'rules' = 'rules';
  let account: string | undefined;

  if (board.posts.length >= 2) {
    await ctx.reportProgress(40, 'Asking what the numbers mean');
    try {
      // Grounded: what worked elsewhere this week is a fact about the web,
      // not about this channel's own numbers.
      const result = await reasonAboutGrowth(ctx, {
        prompt: lessonsPrompt(board, lessons),
        model: input.model,
        credentialId: input.credentialId,
      });
      const parsed = parseLessons(result.text, lessons);
      if (parsed) {
        lessons = parsed;
        source = 'model';
        account = result.accountId;
      } else {
        ctx.logger.warn(`The model's lessons could not be read; using the numbers alone. Reply: ${result.text.slice(0, 2000)}`);
      }
    } catch (cause) {
      // Never the episode's failure: the numbers still speak.
      ctx.logger.warn(`Could not ask the model for lessons (${(cause as Error).message}); using the numbers alone`);
    }
  }

  const brief = briefFrom(lessons, board);
  await ctx.memory.append(`learnings:${slug(input.series ?? 'all')}`, {
    brief,
    lessons: lessons as unknown as Record<string, unknown>,
    judged: board.posts.length,
    winners: board.winners.length,
    losers: board.losers.length,
    medians: board.medians,
    lastExperiment: board.lastExperiment as unknown as Record<string, unknown> | null,
    source,
  });

  await ctx.reportProgress(100, 'Ready');
  return toolResult(
    {
      brief,
      lessons,
      scoreboard: board.posts,
      experiment: lessons.experiment,
      judged: board.posts.length,
      tooYoung: board.tooYoung,
      source,
    },
    {
      metadata: {
        provider: source === 'model' ? 'gemini' : 'rules',
        ...(account ? { account } : {}),
        medians: board.medians,
        lastExperiment: board.lastExperiment,
      },
      metrics: { judged: board.posts.length, winners: board.winners.length, losers: board.losers.length },
    },
  );
}

/** `Sabzi Squad` and `sabzi-squad` are the same scope — the idea node's rule. */
export function slug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export function lessonsPrompt(board: Scoreboard, fallback: Lessons): string {
  const rows = board.posts.slice(0, 20).map(
    (post) =>
      `- [${post.verdict}] ${post.platform} "${post.title}" — ${post.views} views at 24h (${post.vsMedian}× median), ${post.viewsPerHour}/h, like rate ${post.likeRate ?? '?'}, comment rate ${post.commentRate ?? '?'}, CTR ${post.ctr === null ? '?' : `${Math.round(post.ctr * 100)}%`}, watched ${post.watchedShare === null ? '?' : `${Math.round(post.watchedShare * 100)}%`} (avg ${post.averageViewPercent === null ? '?' : `${Math.round(post.averageViewPercent * 100)}%`} of video), posted at ${post.hourLocal}:00${post.hook ? `, hook: "${post.hook}"` : ''}${post.experiment ? `, tried: ${post.experiment}` : ''}`,
  );
  return [
    'You are a short-form video strategist reading one channel\'s own results. Every number is relative to this channel\'s own median — a "winner" did 1.5× or better, a "loser" 0.5× or worse. Do not compare to other channels. A low CTR and a low watched-% are different problems with different fixes: low CTR means the thumbnail/title is not earning the click; low watched-% means the open or pacing loses people who did click. Say which one the data points to before prescribing a fix.',
    board.lastExperiment
      ? `The last episode's experiment was: "${board.lastExperiment.experiment}" — it was a ${board.lastExperiment.verdict} at ${board.lastExperiment.vsMedian}× the median.`
      : null,
    'Posts, best first:',
    ...rows,
    '',
    'Reply with ONLY a JSON object, no prose and no markdown fence, with these keys:',
    '"keep" — an array of 1 to 4 short sentences: patterns the winners share that the next episode must keep (hook shape, subject, length, ending, posting hour). Concrete, from the data above.',
    '"stop" — an array of 0 to 4 short sentences: patterns the losers share to avoid.',
    '"experiment" — ONE sentence: the single change the next episode should test, chosen because it is the most likely to move views. If the last experiment won, say to keep it and name a new one; if it lost, name its opposite.',
    `"bestHourLocal" — the hour of day (0–23) the winners were posted at, or ${fallback.bestHourLocal ?? 'null'}.`,
    '"titleRule" — one sentence on what the winning titles do.',
    '"hookRule" — one sentence on what the winning first lines do.',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

export function parseLessons(reply: string, fallback: Lessons): Lessons | null {
  const json = extractJsonBy(reply, ['keep', 'stop', 'hookRule', 'titleRule', 'experiment', 'bestHourLocal']);
  if (!json) return null;
  const strings = (value: unknown, max: number) =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim().slice(0, 300)).slice(0, max) : [];
  const str = (value: unknown, orElse: string) => (typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, 300) : orElse);
  const keep = strings(json['keep'], 4);
  const experiment = str(json['experiment'], '');
  if (keep.length === 0 || !experiment) return null;
  const hour = typeof json['bestHourLocal'] === 'number' && json['bestHourLocal'] >= 0 && json['bestHourLocal'] <= 23 ? Math.round(json['bestHourLocal']) : fallback.bestHourLocal;
  return {
    keep,
    stop: strings(json['stop'], 4),
    experiment,
    bestHourLocal: hour,
    titleRule: str(json['titleRule'], fallback.titleRule),
    hookRule: str(json['hookRule'], fallback.hookRule),
  };
}

export const insightsLearnTool = defineTool({
  id: 'insights.learn',
  name: 'Learn From Results',
  version: '1.0.0',
  description:
    "Reads how this lab's published posts did, scores each against the channel's own median, and writes the lessons — what to keep, what to stop, the one experiment to try next — as a brief the idea node binds.",
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 6 * 60_000,
  retry: { attempts: 2, backoffMs: 15_000 },
  idempotent: false,
  resources: { pool: 'antigravity' },
  node: { icon: 'TrendingUp', brand: 'gemini' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  execute: (input, ctx) => learn(input, ctx),
});
