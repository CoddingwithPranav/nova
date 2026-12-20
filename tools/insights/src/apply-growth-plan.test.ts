import { describe, expect, it, vi } from 'vitest';
import type { AccountPerformance, MemoryEntry, ToolContext } from '@homelab/tool-sdk';
import type { GrowthGoal, PublishingSettings } from '@homelab/shared';
import { unwrapToolResult } from '@homelab/shared';
import type * as Antigravity from '@homelab/antigravity';

let reply = '';
vi.mock('@homelab/antigravity', async (importOriginal) => ({
  ...(await importOriginal<typeof Antigravity>()),
  askAntigravity: async () => ({
    text: reply,
    thoughts: null,
    accountId: 'acct_1',
    requestedModel: 'gemini-flash',
    effectiveModel: 'gemini-flash',
    finishReason: 'STOP',
    usage: null,
    providerMs: 1,
  }),
}));

const { insightsApplyGrowthPlanTool } = await import('./apply-growth-plan.js');

function account(over: Partial<AccountPerformance> = {}): AccountPerformance {
  return { followersNow: null, followersHistory: [], monetized: null, estimatedRevenueMicros: null, ...over };
}

const goal = (over: Partial<GrowthGoal> = {}): GrowthGoal => ({ credentialId: 'yt_chan', metric: 'subscribers', target: 1000, byDate: '2026-11-08', ...over });

const publishing = (overrides: PublishingSettings['accounts'] = {}): PublishingSettings => ({
  minGapMinutes: 10,
  maxPerDay: 2,
  labGapMinutes: 5,
  order: ['YOUTUBE', 'FACEBOOK', 'INSTAGRAM', 'TIKTOK'],
  accounts: overrides,
});

function ctx(options: { goal: GrowthGoal | null; account: AccountPerformance; publishing: PublishingSettings | null; memoryEntries?: MemoryEntry[] }): ToolContext {
  return {
    jobId: 'job_1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    signal: new AbortController().signal,
    reportProgress: vi.fn(async () => undefined),
    performance: { posts: vi.fn(async () => []), account: vi.fn(async () => options.account) },
    memory: { recent: vi.fn(async () => options.memoryEntries ?? []), append: vi.fn(async () => undefined) },
    settings: {
      growth: vi.fn(async () => ({ goals: options.goal ? [options.goal] : [] })),
      ...(options.publishing ? { publishing: vi.fn(async () => options.publishing) } : {}),
    },
  } as unknown as ToolContext;
}

const input = { platform: 'YOUTUBE' as const, channelCredentialId: 'yt_chan', cooldownDays: 7, credentialId: 'cred_1' };

describe('insightsApplyGrowthPlanTool', () => {
  it('proposes nothing when the channel is on pace', async () => {
    reply = '';
    const result = await insightsApplyGrowthPlanTool.execute(
      input,
      ctx({
        goal: goal({ target: 1000 }),
        account: account({ followersNow: 1200, followersHistory: [{ at: '2026-10-01T00:00:00Z', count: 1000 }, { at: '2026-10-08T00:00:00Z', count: 1200 }] }),
        publishing: publishing(),
      }),
    );
    const { output } = unwrapToolResult(result) as { output: { cooldownActive: boolean; proposal: { currentMaxPerDay: number; proposedMaxPerDay: number | null; reason: string } | null } };
    expect(output.proposal?.proposedMaxPerDay).toBeNull();
  });

  it('proposes a +1 cap, bounded by the platform safe ceiling, when behind pace', async () => {
    reply = '';
    const result = await insightsApplyGrowthPlanTool.execute(
      input,
      ctx({
        goal: goal({ target: 10_000, byDate: '2026-11-08' }),
        account: account({ followersNow: 500, followersHistory: [{ at: '2026-10-01T00:00:00Z', count: 490 }, { at: '2026-10-08T00:00:00Z', count: 500 }] }),
        publishing: publishing(),
      }),
    );
    const { output } = unwrapToolResult(result) as { output: { cooldownActive: boolean; proposal: { currentMaxPerDay: number; proposedMaxPerDay: number | null; reason: string } | null } };
    expect(output.proposal?.currentMaxPerDay).toBe(2);
    expect(output.proposal?.proposedMaxPerDay).toBe(3);
  });

  it('proposes nothing once already at the platform\'s safe ceiling', async () => {
    reply = '';
    const result = await insightsApplyGrowthPlanTool.execute(
      input,
      ctx({
        goal: goal({ target: 10_000, byDate: '2026-11-08' }),
        account: account({ followersNow: 500, followersHistory: [{ at: '2026-10-01T00:00:00Z', count: 490 }, { at: '2026-10-08T00:00:00Z', count: 500 }] }),
        publishing: publishing({ yt_chan: { maxPerDay: 3 } }),
      }),
    );
    const { output } = unwrapToolResult(result) as { output: { cooldownActive: boolean; proposal: { currentMaxPerDay: number; proposedMaxPerDay: number | null; reason: string } | null } };
    expect(output.proposal?.currentMaxPerDay).toBe(3);
    expect(output.proposal?.proposedMaxPerDay).toBeNull();
  });

  it('skips within the cooldown', async () => {
    const result = await insightsApplyGrowthPlanTool.execute(
      input,
      ctx({ goal: goal(), account: account(), publishing: publishing(), memoryEntries: [{ id: 'm1', createdAt: new Date().toISOString(), value: {} }] }),
    );
    const { output } = unwrapToolResult(result) as { output: { cooldownActive: boolean; proposal: { currentMaxPerDay: number; proposedMaxPerDay: number | null; reason: string } | null } };
    expect(output.cooldownActive).toBe(true);
    expect(output.proposal).toBeNull();
  });
});
