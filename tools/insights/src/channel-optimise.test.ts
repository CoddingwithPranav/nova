import { describe, expect, it, vi } from 'vitest';
import type { MemoryEntry, PostPerformance, ToolContext } from '@homelab/tool-sdk';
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

const { insightsOptimiseChannelTool, parseChannelProposal } = await import('./channel-optimise.js');

function post(over: Partial<PostPerformance> & { title: string; externalId: string; views: number; hoursAgo: number }): PostPerformance {
  const { title, externalId, views, hoursAgo, ...rest } = over;
  return {
    postId: externalId,
    platform: 'YOUTUBE',
    externalId,
    url: null,
    title,
    caption: '',
    publishedAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    credentialId: 'yt_chan',
    accountLabel: 'Demo Kitchen',
    workflowRunId: null,
    videoArtifactId: null,
    thumbnailArtifactId: null,
    lengthSeconds: 10,
    latest: { views, likes: 1, comments: 0, shares: null, saves: null, reach: null, watchTimeSeconds: null, avgViewSeconds: 5, followersGained: null, impressions: null, ctr: null, averageViewPercent: null, shortsViewedRate: null },
    viewsAt: { h1: null, h24: views, h72: null },
    hourOfWeek: [],
    trafficSources: [],
    idea: null,
    ...rest,
  };
}

function ctx(posts: PostPerformance[], memoryEntries: MemoryEntry[] = []): ToolContext {
  return {
    jobId: 'job_1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    signal: new AbortController().signal,
    reportProgress: vi.fn(async () => undefined),
    performance: { posts: vi.fn(async () => posts), account: vi.fn(async () => ({ followersNow: null, followersHistory: [], monetized: null, estimatedRevenueMicros: null })) },
    memory: { recent: vi.fn(async () => memoryEntries), append: vi.fn(async () => undefined) },
  } as unknown as ToolContext;
}

const input = {
  channelCredentialId: 'yt_chan',
  lookbackDays: 30,
  cooldownDays: 7,
  minAgeHours: 48,
  currentDescription: 'A food channel.',
  currentTags: 'food,recipes',
  currentPlaylists: [{ title: 'Breakfasts' }],
};

describe('insights.optimiseChannel', () => {
  it('proposes nothing and says so when still within cooldown', async () => {
    const recent = [{ value: { proposal: null }, createdAt: new Date(Date.now() - 2 * 24 * 3_600_000).toISOString() }];
    const { output } = unwrapToolResult(await insightsOptimiseChannelTool.execute(input, ctx([], recent))) as { output: { cooldownActive: boolean; proposal: unknown } };
    expect(output.cooldownActive).toBe(true);
    expect(output.proposal).toBeNull();
  });

  it('matches a retitle back to the real video id by title, and drops a title the model invented', async () => {
    reply = JSON.stringify({
      description: 'Quick, real recipes shot in a real kitchen.',
      tags: 'food,recipes,cooking',
      playlists: 'Breakfasts,Dinners',
      retitle: [
        { title: 'Loser Video', proposedTitle: 'A Much Sharper Title', reason: 'weak hook' },
        { title: 'A Video That Does Not Exist', proposedTitle: 'Nope', reason: 'hallucinated' },
      ],
    });
    const posts = [
      post({ title: 'Winner Video', externalId: 'vid_win', views: 1000, hoursAgo: 72 }),
      post({ title: 'Loser Video', externalId: 'vid_lose', views: 10, hoursAgo: 72 }),
    ];
    const { output } = unwrapToolResult(await insightsOptimiseChannelTool.execute(input, ctx(posts))) as {
      output: { cooldownActive: boolean; proposal: { retitle: unknown[] } | null };
    };
    expect(output.cooldownActive).toBe(false);
    expect(output.proposal?.retitle).toEqual([
      { videoId: 'vid_lose', currentTitle: 'Loser Video', proposedTitle: 'A Much Sharper Title', reason: 'weak hook' },
    ]);
  });

  it('has no name or handle field anywhere in its output schema, whatever the model replies', async () => {
    reply = JSON.stringify({ description: null, tags: null, playlists: null, retitle: [], name: 'New Channel Name', handle: 'newhandle' });
    const { output } = unwrapToolResult(await insightsOptimiseChannelTool.execute(input, ctx([])));
    expect(output).not.toHaveProperty('proposal.name');
    expect(output).not.toHaveProperty('proposal.handle');
    expect(JSON.stringify(output)).not.toContain('New Channel Name');
  });

  it('falls back to no proposal, not a crash, when the model reply is unparseable', async () => {
    reply = 'not json at all';
    const { output } = unwrapToolResult(await insightsOptimiseChannelTool.execute(input, ctx([]))) as { output: { proposal: unknown; source: string } };
    expect(output.proposal).toBeNull();
    expect(output.source).toBe('rules');
  });
});

describe('parseChannelProposal', () => {
  it('reads a well-formed reply', () => {
    const parsed = parseChannelProposal(JSON.stringify({ description: 'x', tags: 'a,b', playlists: 'p', retitle: [] }));
    expect(parsed).toEqual({ description: 'x', tags: 'a,b', playlists: 'p', retitle: [] });
  });

  it('returns null for a reply with none of the expected keys', () => {
    expect(parseChannelProposal('hello')).toBeNull();
  });
});
