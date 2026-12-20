import { z } from 'zod';
import { defineTool, ui, type ToolContext } from '@homelab/tool-sdk';
import { PLATFORM_POSTING_LIMITS, effectivePacing, toolResult } from '@homelab/shared';
import { antigravityCredentialField } from '@homelab/antigravity';
import { reasonAboutGrowth } from './reasoning.js';
import { growthPace } from './strategist.js';

/**
 * The operator's answer to "can the goal change what gets published" (this
 * tool's own growth-engine follow-on, 2026-10-10): yes, but only as a
 * **proposal** — the same shape `insights.optimise-channel` already uses for
 * a retitle or a description. This tool never calls a settings endpoint;
 * there isn't one a worker tool can call today, and building one that lets a
 * background job rewrite `Settings → Publishing` unattended is exactly the
 * "license to spend more… on its own" `growthGoalSchema` rules out
 * (`packages/shared/src/lab-settings.ts`). So the proposal is read by a
 * `approval.request` node, same as every other write in this lab, and
 * applying it — raising the account's `maxPerDay` override — is still a
 * manual trip to Settings → Publishing until that endpoint exists.
 *
 * Only proposes raising the account's own daily cap, bounded by the
 * platform's own "safe" number (`PLATFORM_POSTING_LIMITS`) — never its hard
 * cap, and never below what is already set. A channel already at or past
 * that safe number gets no pacing proposal, only the plain reason why.
 */

const PLATFORM_CREDENTIAL_TYPE = { YOUTUBE: 'google-youtube', FACEBOOK: 'facebook-pages' } as const;
const PLATFORMS = ['YOUTUBE', 'FACEBOOK'] as const;
type GrowthPlatform = (typeof PLATFORMS)[number];

const inputSchema = z.object({
  platform: ui(z.enum(PLATFORMS).default('YOUTUBE').describe('Which platform this channel or Page is on.'), { control: 'select' }),
  // Plain id, not `credential(...)`: the growth goal and the publishing
  // pacing override are both keyed by this same account id, across either
  // platform's own credential type.
  channelCredentialId: z.string().min(1).max(64).describe("The channel or Page's credential id — the same one its growth goal uses."),
  cooldownDays: z.number().int().min(1).max(30).default(7).describe('Skip proposing again within this many days of the last proposal.'),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), { control: 'searchable-select', optionsSource: 'antigravity-models' }),
  credentialId: antigravityCredentialField,
});

const outputSchema = z.object({
  cooldownActive: z.boolean(),
  proposal: z
    .object({
      currentMaxPerDay: z.number(),
      proposedMaxPerDay: z.number().nullable(),
      reason: z.string(),
    })
    .nullable(),
});

function pacingProposal(options: { platform: GrowthPlatform; currentMaxPerDay: number; behind: boolean }): { proposedMaxPerDay: number | null; reason: string } {
  const limits = PLATFORM_POSTING_LIMITS[PLATFORM_CREDENTIAL_TYPE[options.platform]];
  if (!options.behind) return { proposedMaxPerDay: null, reason: 'On pace or ahead — no pacing change proposed.' };
  if (options.currentMaxPerDay >= limits.safe) {
    return {
      proposedMaxPerDay: null,
      reason: `Behind pace, but already at ${options.currentMaxPerDay}/day — ${limits.label}'s own safe ceiling (${limits.safe}/day, from ${limits.basis}). Raising it further risks a spam flag rather than closing the gap; consider the channel optimiser or a new topic instead.`,
    };
  }
  const proposedMaxPerDay = Math.min(options.currentMaxPerDay + 1, limits.safe);
  return {
    proposedMaxPerDay,
    reason: `Behind pace at ${options.currentMaxPerDay}/day. Raising this account's cap to ${proposedMaxPerDay}/day stays within ${limits.label}'s safe range (up to ${limits.safe}/day) — apply it on Settings → Publishing if you agree.`,
  };
}

async function apply(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const scope = `apply-growth-plan:${input.channelCredentialId}`;
  const recent = await ctx.memory.recent(scope, 1);
  const last = recent[0];
  const cooldownMs = input.cooldownDays * 24 * 3_600_000;
  if (last && Date.now() - new Date(last.createdAt).getTime() < cooldownMs) {
    await ctx.reportProgress(100, 'Within cooldown — nothing proposed');
    return toolResult({ cooldownActive: true, proposal: null });
  }

  await ctx.reportProgress(10, 'Reading the goal, the pace and the current pacing');
  const growthSettings = ctx.settings?.growth ? await ctx.settings.growth() : null;
  const goal = growthSettings?.goals.find((entry) => entry.credentialId === input.channelCredentialId) ?? null;
  const account = await ctx.performance.account(input.channelCredentialId, 90);
  const pace = growthPace({ platform: input.platform, goal, account, posts: [] });

  const publishingSettings = ctx.settings?.publishing ? await ctx.settings.publishing() : null;
  const currentMaxPerDay = publishingSettings ? effectivePacing(publishingSettings, input.channelCredentialId).maxPerDay : 2;

  const base = pacingProposal({ platform: input.platform, currentMaxPerDay, behind: pace.status === 'behind' });

  await ctx.reportProgress(60, 'Writing the reason');
  let reason = base.reason;
  try {
    const result = await reasonAboutGrowth(ctx, {
      prompt: [
        'Turn this fact about a growth-goal pacing proposal into one short, plain-language sentence for the operator — no bullet points, no new numbers not given here.',
        reason,
      ].join('\n\n'),
      model: input.model,
      credentialId: input.credentialId,
      webSearch: false,
    });
    if (result.text.trim()) reason = result.text.trim();
  } catch (cause) {
    ctx.logger.warn(`Could not ask the model to phrase the pacing reason (${(cause as Error).message}); using the plain figures`);
  }

  const proposal = { currentMaxPerDay, proposedMaxPerDay: base.proposedMaxPerDay, reason };
  await ctx.memory.append(scope, { proposal });
  await ctx.reportProgress(100, 'Ready');
  return toolResult({ cooldownActive: false, proposal });
}

export const insightsApplyGrowthPlanTool = defineTool({
  id: 'insights.apply-growth-plan',
  name: 'Apply Growth Plan',
  version: '1.0.0',
  description:
    "Reads a channel or Page's pace toward its growth goal and, when behind, proposes raising its own daily publishing cap — bounded by the platform's own safe range. Never applies anything: the proposal is for a review card, same as every other write in this lab, and the actual change is still made on Settings → Publishing by hand.",
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 6 * 60_000,
  retry: { attempts: 2, backoffMs: 15_000 },
  idempotent: false,
  resources: { pool: 'antigravity' },
  node: { icon: 'Rocket', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => apply(input, ctx),
});
