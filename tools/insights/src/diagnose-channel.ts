import { z } from 'zod';
import { defineTool, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { scorePosts } from './score.js';

/**
 * The gate in front of `insights.describe-video` → `insights.rate-video`
 * (operator's call, 2026-10-10): those two cost a real Claude Code sandbox
 * run or an Antigravity call, so they run only when a channel's own recent
 * posts actually look like a problem — not on every video, and not on a
 * young channel with nothing to compare against yet.
 *
 * `decision` is the routing field `channel-growth-weekly`/`page-growth-weekly`
 * key their `when` edges on: `DIAGNOSE` when most of the channel's last
 * `lookback` judged posts came in at half the channel's own median views or
 * worse (`LOSER_AT` in `score.ts`), `OK` otherwise — including simply not
 * having a thumbnail to look at yet, which a `fileReference` node downstream
 * cannot be handed regardless of how badly the channel is doing.
 */

const PLATFORMS = ['YOUTUBE', 'FACEBOOK'] as const;
type DiagnosePlatform = (typeof PLATFORMS)[number];

const inputSchema = z.object({
  platform: ui(z.enum(PLATFORMS).default('YOUTUBE').describe('Which platform this channel or Page is on.'), { control: 'select' }),
  channelCredentialId: z.string().min(1).max(64).describe("The channel or Page's credential id."),
  lookback: z.number().int().min(2).max(10).default(4).describe("How many of the channel's most recent judged posts to check."),
  minAgeHours: z.number().int().min(1).max(168).default(24).describe('Only a post at least this old is judged — a brand-new upload has not had its chance yet.'),
});

const outputSchema = z.object({
  decision: z.enum(['DIAGNOSE', 'OK']),
  reason: z.string(),
  latestThumbnail: z.string().nullable(),
  latestTitle: z.string(),
  latestCaption: z.string(),
});

export function diagnoseVerdict(options: { recent: Array<{ verdict: 'winner' | 'average' | 'loser' }>; lookback: number; hasThumbnail: boolean }): { underperforming: boolean; reason: string } {
  if (options.recent.length < Math.min(3, options.lookback)) {
    return { underperforming: false, reason: `Only ${options.recent.length} judged post(s) so far — not enough yet to call this underperforming.` };
  }
  if (!options.hasThumbnail) {
    return { underperforming: false, reason: 'No thumbnail on the most recent post to look at yet.' };
  }
  const losers = options.recent.filter((post) => post.verdict === 'loser').length;
  const underperforming = losers >= Math.ceil(options.recent.length * 0.75);
  return {
    underperforming,
    reason: underperforming
      ? `${losers} of its last ${options.recent.length} judged posts did half the channel's median views or worse — worth a second opinion on the most recent one.`
      : `${losers} of its last ${options.recent.length} judged posts underperformed — not enough of a pattern yet.`,
  };
}

async function diagnose(input: z.infer<typeof inputSchema> & { platform: DiagnosePlatform }, ctx: ToolContext) {
  await ctx.reportProgress(20, "Reading the channel's recent posts");
  const posts = await ctx.performance.posts({ credentialIds: [input.channelCredentialId], sinceDays: 60, limit: 50 });
  const board = scorePosts(posts, { minAgeHours: input.minAgeHours });
  const judgedNewestFirst = [...board.posts].sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
  const recent = judgedNewestFirst.slice(0, input.lookback);

  const latest = [...posts].sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime())[0] ?? null;
  const latestThumbnail = latest?.thumbnailArtifactId ?? null;

  const { underperforming, reason } = diagnoseVerdict({ recent, lookback: input.lookback, hasThumbnail: Boolean(latestThumbnail) });

  await ctx.reportProgress(100, 'Ready');
  if (!underperforming) return toolResult({ decision: 'OK' as const, reason, latestThumbnail: null, latestTitle: '', latestCaption: '' });
  return toolResult({ decision: 'DIAGNOSE' as const, reason, latestThumbnail, latestTitle: latest!.title, latestCaption: latest!.caption });
}

export const insightsDiagnoseChannelTool = defineTool({
  id: 'insights.diagnose-channel',
  name: 'Diagnose a Struggling Channel',
  version: '1.0.0',
  description:
    "Checks a channel or Page's last few judged posts against its own median and decides whether it is worth a second opinion on the most recent one — routes to `insights.describe-video` and `insights.rate-video` only when most of them underperformed, never on every video.",
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 60_000,
  retry: { attempts: 2, backoffMs: 10_000 },
  idempotent: false,
  node: { icon: 'Stethoscope' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => diagnose(input, ctx),
});
