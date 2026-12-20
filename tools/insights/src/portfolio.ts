import { z } from 'zod';
import { defineTool, type ToolContext } from '@homelab/tool-sdk';
import { MIN_POSTS_TO_JUDGE, toolResult } from '@homelab/shared';
import { TOPIC_CADENCES, type TopicCadence } from '@homelab/shared';
import { scorePosts } from './score.js';

/**
 * Reads every enabled topic's own recent results and says which are winning,
 * losing, or still too young to tell — and what to do about it.
 *
 * Proposes only. Per the operator's "stay conservative on account risk"
 * instruction, nothing here mutates a topic's settings: there is, as of this
 * tool, no sanctioned write path from a tool back into lab settings (writing
 * one, and the `ideas.autoDropLosingTopics` opt-in gate the growth-engine
 * plan describes, is a follow-up — building a write path under time pressure
 * without the usual care is exactly the kind of shortcut that plan warns
 * against). Every run's proposals are written to `ctx.memory` under
 * `portfolio:suggestions`, for the dashboard and Discord to read and for the
 * operator to act on by hand in Settings → Ideas.
 */

const inputSchema = z.object({
  lookbackDays: z.number().int().min(14).max(180).default(60),
  minAgeHours: z.number().int().min(1).max(168).default(24),
});

const proposalSchema = z.object({
  key: z.string(),
  label: z.string(),
  action: z.enum(['disable', 'increase', 'watch']),
  reason: z.string(),
  from: z.string().nullable(),
  to: z.string().nullable(),
});

const outputSchema = z.object({
  topics: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      status: z.enum(['winning', 'losing', 'even', 'tooYoung']),
      judged: z.number(),
      winners: z.number(),
      losers: z.number(),
    }),
  ),
  proposals: z.array(proposalSchema),
});

/** One cadence step toward more frequent ('daily' is already the fastest). */
function faster(cadence: TopicCadence): TopicCadence | null {
  const index = TOPIC_CADENCES.indexOf(cadence);
  return index > 0 ? TOPIC_CADENCES[index - 1]! : null;
}

async function review(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  await ctx.reportProgress(10, 'Reading the topics');
  const ideas = ctx.settings?.ideas ? await ctx.settings.ideas() : null;
  const topics = (ideas?.niches ?? []).filter((topic) => topic.enabled);
  if (topics.length === 0) {
    await ctx.reportProgress(100, 'No topics to review');
    return toolResult({ topics: [], proposals: [] });
  }

  const results: Array<{ key: string; label: string; status: 'winning' | 'losing' | 'even' | 'tooYoung'; judged: number; winners: number; losers: number }> = [];
  const proposals: Array<z.infer<typeof proposalSchema>> = [];

  for (const [index, topic] of topics.entries()) {
    await ctx.reportProgress(10 + Math.round((80 * index) / topics.length), `Reading ${topic.label}`);
    const posts = await ctx.performance.posts({ series: topic.label, sinceDays: input.lookbackDays, limit: 100 });
    const board = scorePosts(posts, { minAgeHours: input.minAgeHours });
    const judged = board.posts.length;

    if (judged < MIN_POSTS_TO_JUDGE) {
      results.push({ key: topic.key, label: topic.label, status: 'tooYoung', judged, winners: board.winners.length, losers: board.losers.length });
      continue;
    }

    // "Majority of all judged posts" cannot define a loser topic: a median
    // puts roughly half of any distribution at or above it by construction,
    // so a true majority below half the median is all but mathematically
    // impossible except in a true outlier case. The honest comparison is
    // simply more losers than winners, or the reverse.
    const status: 'winning' | 'losing' | 'even' =
      board.losers.length > board.winners.length ? 'losing' : board.winners.length > board.losers.length ? 'winning' : 'even';
    results.push({ key: topic.key, label: topic.label, status, judged, winners: board.winners.length, losers: board.losers.length });

    if (status === 'losing') {
      proposals.push({
        key: topic.key,
        label: topic.label,
        action: 'disable',
        reason: `${board.losers.length} of ${judged} judged posts were losers (at or below 0.5× the channel's own median) over the last ${input.lookbackDays} days.`,
        from: 'enabled',
        to: 'disabled',
      });
    } else if (status === 'winning') {
      const next = faster(topic.cadence);
      proposals.push({
        key: topic.key,
        label: topic.label,
        action: next ? 'increase' : 'watch',
        reason: `${board.winners.length} of ${judged} judged posts were winners (at or above 1.5× the channel's own median) over the last ${input.lookbackDays} days.`,
        from: topic.cadence,
        to: next ?? topic.cadence,
      });
    }
  }

  await ctx.memory.append('portfolio:suggestions', {
    topics: results as unknown as Record<string, unknown>[],
    proposals: proposals as unknown as Record<string, unknown>[],
  });

  await ctx.reportProgress(100, 'Ready');
  return toolResult({ topics: results, proposals });
}

export const insightsReviewPortfolioTool = defineTool({
  id: 'insights.review-portfolio',
  name: 'Review Topic Portfolio',
  version: '1.0.0',
  description:
    "Reads every enabled topic's own recent results and says which are winning, losing, or still too young — and proposes dropping a loser or posting a winner more often. Proposes only; nothing here changes a topic's settings.",
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 6 * 60_000,
  retry: { attempts: 2, backoffMs: 15_000 },
  idempotent: true,
  node: { icon: 'LayoutGrid', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => review(input, ctx),
});
