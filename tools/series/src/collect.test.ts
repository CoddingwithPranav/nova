import { describe, expect, it, vi } from 'vitest';
import type { PostPerformance, ToolContext } from '@homelab/tool-sdk';
import { unwrapToolResult } from '@homelab/shared';
import { collectTool } from './collect.js';

/**
 * The parts of an arc, gathered from what the lab published (ADR 0036). The
 * decision is the whole point: COMPLETE only when every part is there and
 * this episode is the arc's last; anything else is WAIT, never a failure —
 * a missing part is a fact about history, not an error in this run.
 */

function post(episode: number, over: Partial<PostPerformance> = {}): PostPerformance {
  return {
    postId: `p${episode}`,
    platform: 'YOUTUBE',
    externalId: `yt${episode}`,
    url: `https://youtu.be/yt${episode}`,
    title: `Episode ${episode} title`,
    caption: '',
    publishedAt: new Date(Date.UTC(2026, 8, episode)).toISOString(),
    credentialId: 'yt-chan',
    accountLabel: 'Shiny',
    workflowRunId: `run${episode}`,
    videoArtifactId: `vid${episode}`,
    thumbnailArtifactId: `thumb${episode}`,
    lengthSeconds: 30,
    latest: { views: 1, likes: null, comments: null, shares: null, saves: null, reach: null, watchTimeSeconds: null, avgViewSeconds: null, followersGained: null, impressions: null, ctr: null, averageViewPercent: null, shortsViewedRate: null },
    viewsAt: { h1: null, h24: null, h72: null },
    hourOfWeek: [],
    trafficSources: [],
    idea: { title: `Episode ${episode} title`, hook: null, theme: null, episode, experiment: null, series: 'Shiny', arc: Math.ceil(episode / 4), arcPosition: ((episode - 1) % 4) + 1, arcTitle: episode <= 4 ? 'The Strawberry Heist' : 'The Pearl Bakery' },
    ...over,
  };
}

function ctx(posts: PostPerformance[], artifacts: Record<string, { filename: string; mimeType: string; bytes: number }> = {}): ToolContext {
  return {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    signal: new AbortController().signal,
    reportProgress: vi.fn(async () => undefined),
    performance: { posts: vi.fn(async () => posts), account: vi.fn(async () => ({ followersNow: null, followersHistory: [], monetized: null, estimatedRevenueMicros: null })) },
    readArtifact: vi.fn(async (id: string) => {
      const known = artifacts[id] ?? { filename: `${id}.mp4`, mimeType: 'video/mp4', bytes: 100 };
      return { id, ...known, kind: 'VIDEO', stream: { destroy: vi.fn() } };
    }),
  } as unknown as ToolContext;
}

const input = (episode: number) => collectTool.inputSchema.parse({ series: 'Shiny', arcLength: 4, episode, platform: 'youtube' });

describe('series.collect', () => {
  it('compiles when the last part is published and every part is there, in part order', async () => {
    const posts = [post(4), post(2), post(1), post(3)]; // newest first, as the reader answers
    const { output } = unwrapToolResult(await collectTool.execute(input(4), ctx(posts)));
    expect(output.decision).toBe('COMPILE');
    expect(output.files.map((file) => file.artifactId)).toEqual(['vid1', 'vid2', 'vid3', 'vid4']);
    expect(output.thumbnail?.artifactId).toBe('thumb1');
    expect(output.title).toBe('The Strawberry Heist — Shiny, the full story');
    expect(output.description).toContain('Part 1: Episode 1 title\nhttps://youtu.be/yt1');
    expect(output.description).toContain('Part 4: Episode 4 title');
    expect(output.description).toMatch(/Made with AI\.$/);
    expect(output.found).toBe(4);
    expect(output.missing).toEqual([]);
    expect(output.arc).toBe(1);
  });

  it('waits on an earlier part of the arc, even with everything so far published', async () => {
    const { output } = unwrapToolResult(await collectTool.execute(input(2), ctx([post(2), post(1)])));
    expect(output.decision).toBe('WAIT');
    expect(output.files).toEqual([]);
    expect(output.reason).toMatch(/part 2 of 4/);
  });

  it('waits when a part is missing, and names it', async () => {
    const { output } = unwrapToolResult(await collectTool.execute(input(4), ctx([post(4), post(2), post(1)])));
    expect(output.decision).toBe('WAIT');
    expect(output.missing).toEqual([3]);
    expect(output.reason).toMatch(/part 3/i);
  });

  it('ignores another arc\'s parts and takes the newest post of a part published twice', async () => {
    const twice = post(6, { postId: 'p6b', externalId: 'again', videoArtifactId: 'vid6b', publishedAt: new Date(Date.UTC(2026, 8, 20)).toISOString() });
    const posts = [post(8), post(7), twice, post(6), post(5), post(4), post(3), post(2), post(1)];
    const { output } = unwrapToolResult(await collectTool.execute(input(8), ctx(posts)));
    expect(output.decision).toBe('COMPILE');
    expect(output.arc).toBe(2);
    expect(output.files.map((file) => file.artifactId)).toEqual(['vid5', 'vid6b', 'vid7', 'vid8']);
    expect(output.title).toBe('The Pearl Bakery — Shiny, the full story');
  });

  it('waits when a part\'s file is gone from storage, rather than compiling three parts', async () => {
    const context = ctx([post(4), post(3), post(2), post(1)]);
    (context.readArtifact as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => {
      if (id === 'vid2') throw new Error('No artifact vid2');
      return { id, filename: `${id}.mp4`, mimeType: 'video/mp4', bytes: 100, kind: 'VIDEO', stream: { destroy: vi.fn() } };
    });
    const { output } = unwrapToolResult(await collectTool.execute(input(4), context));
    expect(output.decision).toBe('WAIT');
    expect(output.missing).toEqual([2]);
    expect(output.reason).toMatch(/file of part 2/i);
  });

  it('names the archive, and the setting that prevents it, when a part has been moved to the cold tier', async () => {
    // A published part is archived to Drive after Settings → Storage →
    // "archive after" days, and the worker holds no Drive credential on
    // purpose — so an arc published slower than that cannot be cut together
    // until the setting is raised. That is a fix, and worth saying.
    const context = ctx([post(4), post(3), post(2), post(1)]);
    (context.readArtifact as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => {
      if (id === 'vid1') throw new Error('Artifact vid1 has been archived to gdrive and cannot be read by a tool.');
      return { id, filename: `${id}.mp4`, mimeType: 'video/mp4', bytes: 100, kind: 'VIDEO', stream: { destroy: vi.fn() } };
    });
    const { output } = unwrapToolResult(await collectTool.execute(input(4), context));
    expect(output.decision).toBe('WAIT');
    expect(output.missing).toEqual([1]);
    expect(output.reason).toMatch(/archived/i);
    expect(output.reason).toMatch(/archive after/i);
  });

  it('falls back to a plain title when no part recorded an arc title, and to the series when asked for a specific channel', async () => {
    const posts = [1, 2, 3, 4].map((episode) => post(episode, { idea: { ...post(episode).idea!, arcTitle: null } }));
    const context = ctx(posts);
    const { output } = unwrapToolResult(await collectTool.execute(collectTool.inputSchema.parse({ series: 'Shiny', arcLength: 4, episode: 4, platform: 'youtube', credentialId: 'yt-chan' }), context));
    expect(output.title).toBe('Shiny — story 1, the full story');
    expect(context.performance.posts).toHaveBeenCalledWith(expect.objectContaining({ series: 'Shiny', platforms: ['YOUTUBE'], credentialIds: ['yt-chan'] }));
  });
});
