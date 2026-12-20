import { describe, expect, it, vi } from 'vitest';
import { ideaNicheSchema } from '@homelab/shared';
import { TOPIC_VIDEO_NEXT_NODE } from '@homelab/templates';
import { toolRegistry } from '@homelab/tool-registry';
import { IdeasService } from './ideas.service.js';

/**
 * What happens when the operator decides on a Reel-import's review
 * (`reel-to-automation` Task 6, and the final fix wave): approving posts the
 * reviewed video to the chosen channels (`publishReelVideo`) and turns the
 * one-off run into a standing, recurring topic under the same character
 * series — a new `Workflow` via `topicGraph` and three `WEEKLY` schedules
 * (Mon/Wed/Fri); rejecting discards the idea, the run, its files and the
 * workflow made for it.
 */

type Credential = { id: string; type: string; metadata?: Record<string, unknown> | null };

function setup(options: {
  idea?: { id: string; nicheKey: string; payload: Record<string, unknown> } | null;
  credentials?: Credential[];
  nodeRuns?: Record<string, { output?: unknown; resolvedInput?: unknown }>;
  run?: { workflowId: string } | null;
  otherRuns?: number;
  settingsRefuse?: boolean;
} = {}) {
  const idea = options.idea === undefined ? { id: 'idea-1', nicheKey: 'reel-test', payload: {} } : options.idea;
  const credentials = options.credentials ?? [];
  const nodeRuns = options.nodeRuns ?? {};
  let ideasSection = { timeZone: 'Asia/Kolkata', niches: [] as Array<Record<string, unknown>> };
  const prisma = {
    client: {
      contentIdea: {
        findUnique: vi.fn(async () => idea),
        deleteMany: vi.fn(async () => ({ count: idea ? 1 : 0 })),
      },
      credential: {
        findMany: vi.fn(async (args?: { where?: { id?: { in: string[] } } }) =>
          credentials.filter((c) => !args?.where?.id || args.where.id.in.includes(c.id)),
        ),
      },
      nodeRun: {
        findFirst: vi.fn(async ({ where }: { where: { nodeId: string } }) => nodeRuns[where.nodeId] ?? null),
      },
      workflowRun: {
        findUnique: vi.fn(async () => (options.run === undefined ? { workflowId: 'wf-reel' } : options.run)),
        count: vi.fn(async () => options.otherRuns ?? 0),
      },
      artifact: { findMany: vi.fn(async () => [{ id: 'art-video' }, { id: 'art-sheet' }]) },
      nodeMemory: { deleteMany: vi.fn(async () => ({ count: 1 })) },
    },
  };
  const settings = {
    get: vi.fn(async () => ({ ideas: ideasSection })),
    // The real write path validates every niche; a refusal is what Fix 7's
    // ordering guards against.
    update: vi.fn(async (patch: { ideas: typeof ideasSection }) => {
      if (options.settingsRefuse) throw new Error('niche: too long');
      for (const niche of patch.ideas.niches) ideaNicheSchema.parse(niche);
      ideasSection = patch.ideas;
    }),
  };
  const workflows = {
    create: vi.fn(async (input: { name: string; description?: string; graph: unknown }, _actor?: string) => ({ id: 'wf-auto', ...input })),
    remove: vi.fn(async () => ({ deleted: true })),
  };
  const schedules = {
    create: vi.fn(async (_wfId: string, input: { weekday?: number }) => ({ id: `sch-${input.weekday}`, ...input })),
  };
  const artifacts = { removeMany: vi.fn(async (ids: string[]) => ({ deleted: ids.length, failed: 0, results: [] })) };
  const runs = { removeMany: vi.fn(async (ids: string[]) => ({ deleted: ids.length, failed: 0, results: ids.map((id) => ({ id, deleted: true })) })) };
  // The real tool schemas: a job input the tool would refuse fails here as it would in `JobsService.create`.
  let nextJob = 0;
  const jobs = {
    create: vi.fn(async (input: { toolId: string; input: unknown; idempotencyKey?: string }, _userId?: string) => {
      toolRegistry.validateInput(input.toolId, input.input);
      nextJob += 1;
      return { id: `job-${nextJob}` };
    }),
  };
  const service = new IdeasService(
    prisma as never,
    {} as never,
    settings as never,
    artifacts as never,
    workflows as never,
    schedules as never,
    runs as never,
    jobs as never,
  );
  return { service, prisma, workflows, schedules, settings, artifacts, runs, jobs, current: () => ideasSection };
}

const finishedRun = {
  stitch: { output: { file: { type: 'file', artifactId: 'art-video', filename: 'topic-video.mp4', mimeType: 'video/mp4', size: 1, previewable: true }, format: 'mp4', durationSeconds: 40 } },
  package: { output: { title: 'Glass Fruit Bowl', description: 'A bowl of glass fruit catches the light.', caption: 'Glass fruit ✨ #asmr', kit: {} } },
};

describe('automateFromReel', () => {
  it('creates a topic and three weekly schedules on the chosen channels', async () => {
    const { service, workflows, schedules, current } = setup({
      idea: { id: 'idea-1', nicheKey: 'reel-test', payload: { styleBrief: 'festive · upbeat', contentType: 'story', sourceUrl: 'https://instagram.com/reel/abc' } },
    });

    const result = await service.automateFromReel('idea-1', { youtubeChannel: 'yt-cred' }, 'op', 'reel-0a1b2c3d-4');

    expect(workflows.create).toHaveBeenCalledTimes(1);
    expect(schedules.create).toHaveBeenCalledTimes(3);
    const weekdays = schedules.create.mock.calls.map(([, input]) => (input as { weekday: number }).weekday);
    expect(new Set(weekdays).size).toBe(3);
    expect(result).toEqual({ workflowId: 'wf-auto', scheduleIds: ['sch-1', 'sch-3', 'sch-5'] });
    expect(current().niches).toEqual([expect.objectContaining({ key: 'reel-0a1b2c3d-4', youtubeChannel: 'yt-cred', automationWorkflowId: 'wf-auto' })]);
  });

  it("takes the one-off run's character series as the topic key, so the automation's character node reuses that sheet", async () => {
    const { service, workflows, current } = setup({ idea: { id: 'idea-1', nicheKey: 'reel-test', payload: { styleBrief: 'warm light', contentType: 'story' } } });

    await service.automateFromReel('idea-1', {}, 'op', 'reel-0a1b2c3d-4');

    expect(current().niches[0]!['key']).toBe('reel-0a1b2c3d-4');
    const graph = workflows.create.mock.calls[0]![0].graph as { nodes: Array<{ id: string; inputs: Record<string, { kind: string; value?: unknown; fromNode?: string; path?: string }> }> };
    // The topic template's character node draws under its "next idea" node's topicKey…
    const character = graph.nodes.find((n) => n.id === 'character')!;
    expect(character.inputs['series']).toMatchObject({ kind: 'binding', fromNode: TOPIC_VIDEO_NEXT_NODE, path: 'topicKey' });
    // …which is pinned to the same series the reel run drew its sheet under.
    const next = graph.nodes.find((n) => n.id === TOPIC_VIDEO_NEXT_NODE)!;
    expect(next.inputs['topicKey']).toEqual({ kind: 'literal', value: 'reel-0a1b2c3d-4' });
  });

  it('falls back to a key seeded by the idea id when no series is known', async () => {
    const { service, current } = setup({ idea: { id: 'idea-1', nicheKey: 'reel-test', payload: { styleBrief: 'warm light' } } });
    await service.automateFromReel('idea-1', {}, 'op');
    expect(current().niches[0]!['key']).toBe('reel-idea-1');
  });

  it('picks the showcase template when the reel was classified as one', async () => {
    const { service, current } = setup({ idea: { id: 'idea-1', nicheKey: 'reel-test', payload: { styleBrief: 'four quick subjects', contentType: 'showcase' } } });
    await service.automateFromReel('idea-1', {}, 'op', 'reel-0a1b2c3d-4');
    expect(current().niches[0]!['format']).toBe('showcase');
  });

  it('never puts the source URL in a prompt-facing field — only on the workflow description', async () => {
    const { service, workflows, current } = setup({
      idea: { id: 'idea-1', nicheKey: 'reel-test', payload: { styleBrief: 'festive · upbeat', contentType: 'story', sourceUrl: 'https://instagram.com/reel/abc' } },
    });

    await service.automateFromReel('idea-1', {}, 'op', 'reel-0a1b2c3d-4');

    const niche = current().niches[0]!;
    expect(niche['niche']).toBe('festive · upbeat');
    expect(niche['direction']).toBe('festive · upbeat');
    expect(JSON.stringify(niche)).not.toContain('instagram.com');
    expect(JSON.stringify(workflows.create.mock.calls[0]![0].graph)).not.toContain('instagram.com');
    expect(workflows.create.mock.calls[0]![0].description).toContain('https://instagram.com/reel/abc');
  });

  it('uses a safe niche when the reel left no style brief', async () => {
    const { service, current } = setup({ idea: { id: 'idea-1', nicheKey: 'reel-test', payload: { sourceUrl: 'https://instagram.com/reel/abc' } } });
    await service.automateFromReel('idea-1', {}, 'op', 'reel-0a1b2c3d-4');
    expect(current().niches[0]!['niche']).toBe('Reels inspired by reel-test');
    expect(JSON.stringify(current().niches[0])).not.toContain('instagram.com');
  });

  it('writes the topic before creating the workflow or any schedule', async () => {
    const { service, settings, workflows, schedules } = setup({ idea: { id: 'idea-1', nicheKey: 'reel-test', payload: { styleBrief: 'warm light' } } });
    await service.automateFromReel('idea-1', {}, 'op', 'reel-0a1b2c3d-4');
    const firstWrite = settings.update.mock.invocationCallOrder[0]!;
    expect(firstWrite).toBeLessThan(workflows.create.mock.invocationCallOrder[0]!);
    expect(firstWrite).toBeLessThan(Math.min(...schedules.create.mock.invocationCallOrder));
  });

  it('creates no workflow and no schedule when the topic is refused', async () => {
    const { service, workflows, schedules } = setup({ idea: { id: 'idea-1', nicheKey: 'reel-test', payload: { styleBrief: 'warm light' } }, settingsRefuse: true });
    await expect(service.automateFromReel('idea-1', {}, 'op', 'reel-0a1b2c3d-4')).rejects.toThrow('too long');
    expect(workflows.create).not.toHaveBeenCalled();
    expect(schedules.create).not.toHaveBeenCalled();
  });

  it('refuses an unknown idea rather than silently creating a topic', async () => {
    const { service } = setup({ idea: null });
    await expect(service.automateFromReel('missing', {}, 'op')).rejects.toThrow('missing');
  });
});

describe('publishReelVideo', () => {
  it("queues a YouTube post of the run's own stitched video, under the package node's title, for an official channel", async () => {
    const { service, jobs } = setup({ credentials: [{ id: 'yt-1', type: 'google-youtube' }], nodeRuns: finishedRun });

    const result = await service.publishReelVideo('run-1', { youtubeChannel: 'yt-1' }, 'op');

    expect(result).toEqual({ jobIds: ['job-1'] });
    expect(jobs.create).toHaveBeenCalledTimes(1);
    const [call, userId] = jobs.create.mock.calls[0]!;
    expect(userId).toBe('op');
    expect(call).toEqual({
      toolId: 'youtube.publish',
      idempotencyKey: 'reel-publish:run-1:youtube',
      input: {
        account: 'yt-1',
        video: { artifactId: 'art-video' },
        title: 'Glass Fruit Bowl',
        description: 'A bowl of glass fruit catches the light.',
        privacy: 'public',
        madeForKids: false,
        syntheticMedia: true,
      },
    });
  });

  it('uses the Studio upload for a gateway channel', async () => {
    const { service, jobs } = setup({ credentials: [{ id: 'yt-s', type: 'youtube-studio' }], nodeRuns: finishedRun });
    await service.publishReelVideo('run-1', { youtubeChannel: 'yt-s' }, 'op');
    expect(jobs.create.mock.calls[0]![0]).toMatchObject({
      toolId: 'apiwrapper.youtube.upload',
      input: { account: 'yt-s', video: { artifactId: 'art-video' }, title: 'Glass Fruit Bowl', notifySubscribers: true },
    });
  });

  it('posts the caption to a Facebook Page, with the Page id its connection manages', async () => {
    const { service, jobs } = setup({
      credentials: [{ id: 'fb-1', type: 'facebook-pages', metadata: { pages: JSON.stringify([{ id: 'page-9' }]) } }],
      nodeRuns: finishedRun,
    });
    await service.publishReelVideo('run-1', { facebookPage: 'fb-1' }, 'op');
    expect(jobs.create.mock.calls[0]![0]).toEqual({
      toolId: 'facebook.publish',
      idempotencyKey: 'reel-publish:run-1:facebook',
      input: { account: 'fb-1', page: 'page-9', video: { artifactId: 'art-video' }, description: 'Glass fruit ✨ #asmr', state: 'PUBLISHED' },
    });
  });

  it('uses the Business Suite upload for a gateway Page, and posts both channels when both were chosen', async () => {
    const { service, jobs } = setup({
      credentials: [{ id: 'yt-1', type: 'google-youtube' }, { id: 'fb-s', type: 'facebook-studio' }],
      nodeRuns: finishedRun,
    });
    const result = await service.publishReelVideo('run-1', { youtubeChannel: 'yt-1', facebookPage: 'fb-s' }, 'op');
    expect(result.jobIds).toHaveLength(2);
    expect(jobs.create.mock.calls[1]![0]).toMatchObject({
      toolId: 'apiwrapper.facebook.upload',
      input: { account: 'fb-s', video: { artifactId: 'art-video' }, title: 'Glass Fruit Bowl', description: 'Glass fruit ✨ #asmr', aiLabel: true },
    });
  });

  it('queues nothing when no channel was chosen', async () => {
    const { service, jobs } = setup({ nodeRuns: finishedRun });
    expect(await service.publishReelVideo('run-1', {}, 'op')).toEqual({ jobIds: [] });
    expect(jobs.create).not.toHaveBeenCalled();
  });

  it('refuses, queuing nothing, when the run has no stitched video', async () => {
    const { service, jobs } = setup({ credentials: [{ id: 'yt-1', type: 'google-youtube' }], nodeRuns: { package: finishedRun.package } });
    await expect(service.publishReelVideo('run-1', { youtubeChannel: 'yt-1' }, 'op')).rejects.toThrow('no finished video');
    expect(jobs.create).not.toHaveBeenCalled();
  });

  it('still queues the other channel when one refuses, then reports the refusal', async () => {
    const { service, jobs } = setup({
      // A Pages connection that names no Page: `facebook.publish` refuses an empty `page`.
      credentials: [{ id: 'yt-1', type: 'google-youtube' }, { id: 'fb-1', type: 'facebook-pages', metadata: {} }],
      nodeRuns: finishedRun,
    });
    await expect(service.publishReelVideo('run-1', { youtubeChannel: 'yt-1', facebookPage: 'fb-1' }, 'op')).rejects.toThrow('1 queued');
    expect(jobs.create).toHaveBeenCalledTimes(2);
  });
});

describe('discardReelIdea', () => {
  it("deletes the run's files, the run, what it remembered, its workflow and the idea", async () => {
    const { service, prisma, artifacts, runs, workflows } = setup();

    await service.discardReelIdea('idea-1', 'run-1', 'op');

    expect(prisma.client.artifact.findMany).toHaveBeenCalledWith({ where: { job: { nodeRun: { workflowRunId: 'run-1' } } }, select: { id: true } });
    expect(artifacts.removeMany).toHaveBeenCalledWith(['art-video', 'art-sheet'], expect.any(String));
    expect(runs.removeMany).toHaveBeenCalledWith(['run-1']);
    expect(prisma.client.nodeMemory.deleteMany).toHaveBeenCalledWith({ where: { workflowRunId: 'run-1' } });
    expect(workflows.remove).toHaveBeenCalledWith('wf-reel');
    expect(prisma.client.contentIdea.deleteMany).toHaveBeenCalledWith({ where: { id: 'idea-1' } });
    // Files go before the run: once the run's jobs are gone nothing finds them by run.
    expect(artifacts.removeMany.mock.invocationCallOrder[0]!).toBeLessThan(runs.removeMany.mock.invocationCallOrder[0]!);
  });

  it('keeps the workflow when another run of it remains', async () => {
    const { service, workflows, runs } = setup({ otherRuns: 1 });
    await service.discardReelIdea('idea-1', 'run-1', 'op');
    expect(runs.removeMany).toHaveBeenCalled();
    expect(workflows.remove).not.toHaveBeenCalled();
  });

  it('refuses, keeping the workflow, when the run cannot be deleted', async () => {
    const { service, workflows, runs } = setup();
    runs.removeMany.mockResolvedValueOnce({ deleted: 0, failed: 1, results: [{ id: 'run-1', deleted: false, error: 'Still running' }] } as never);
    await expect(service.discardReelIdea('idea-1', 'run-1', 'op')).rejects.toThrow('Still running');
    expect(workflows.remove).not.toHaveBeenCalled();
  });

  it('still deletes the idea when the run is already gone', async () => {
    const { service, prisma, runs } = setup({ run: null });
    await service.discardReelIdea('idea-1', 'run-1', 'op');
    expect(runs.removeMany).not.toHaveBeenCalled();
    expect(prisma.client.contentIdea.deleteMany).toHaveBeenCalledWith({ where: { id: 'idea-1' } });
  });

  it('does nothing (not an error) when the idea is already gone', async () => {
    const { service } = setup({ idea: null, run: null });
    await expect(service.discardReelIdea('missing')).resolves.toBeUndefined();
  });
});
