import { describe, expect, it, vi } from 'vitest';
import { YOUTUBE_CHANNELS_PACK } from '@homelab/shared';
import type { PrismaService } from '../prisma/prisma.service.js';
import { withSoleAccounts } from '../common/tool-credential-fields.js';
import { IdeasService, topicGraph } from './ideas.service.js';

/** Topic packs and "Automate it" (docs/ideas-studio.md). */
function setup(niches: Array<{ key: string; label: string; automationWorkflowId?: string }>) {
  const ideaRows: Array<{ nicheKey: string; title: string; payload: unknown }> = [];
  let ideas = { enabled: true, hourLocal: 6, timeZone: 'Asia/Kathmandu', count: 5, niches: niches.map((n) => ({ niche: 'x', direction: '', language: 'English', region: 'IN', enabled: true, cadence: 'daily', format: 'story', ...n })) };
  const client = {
    contentIdea: {
      groupBy: vi.fn(async () => []),
      findFirst: vi.fn(async ({ where }: { where: { nicheKey: string; title: { equals: string } } }) => ideaRows.find((r) => r.nicheKey === where.nicheKey && r.title.toLowerCase() === where.title.equals.toLowerCase()) ?? null),
      create: vi.fn(async ({ data }: { data: { nicheKey: string; title: string; payload: unknown } }) => {
        ideaRows.push(data);
        return data;
      }),
    },
    workflow: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (where.id === 'wf-old' ? { id: 'wf-old' } : null)) },
    job: { findFirst: vi.fn(async () => null) },
    credential: { findMany: vi.fn(async () => [{ id: 'kokoro-1', type: 'kokoro' }, { id: 'yt-1', type: 'google-youtube' }, { id: 'yt-2', type: 'google-youtube' }]) },
    workflowRun: { findMany: vi.fn(async () => [{ id: 'run-live' }]) },
  };
  const settings = {
    get: vi.fn(async () => ({ ideas })),
    update: vi.fn(async (patch: { ideas: typeof ideas }) => {
      ideas = patch.ideas;
    }),
  };
  const workflows = { removeMany: vi.fn(async (ids: string[]) => ({ deleted: ids.length })), create: vi.fn(async (input: { name: string; graph: { nodes: Array<{ id: string; inputs: Record<string, unknown> }> } }) => ({ id: 'wf-new', ...input })) };
  const schedules = {
    create: vi.fn(async (_id: string, input: { hour: number; minute: number }) => ({ id: 'sch-1', ...input })),
    listForWorkflow: vi.fn(async () => [{ id: 'sch-old', enabled: true }]),
    update: vi.fn(async () => ({})),
  };
  const runs = { cancel: vi.fn(async () => ({})) };
  const service = new IdeasService({ client } as unknown as PrismaService, {} as never, settings as never, {} as never, workflows as never, schedules as never, runs as never, {} as never);
  return { service, ideaRows, workflows, schedules, runs, client, current: () => ideas };
}

describe('importing a topic pack', () => {
  it('adds every topic with its example idea, and changes nothing the second time', async () => {
    const { service, ideaRows, current } = setup([]);
    const first = await service.importPack(YOUTUBE_CHANNELS_PACK.id, 'op');
    expect(first.added).toHaveLength(15);
    expect(first.examples).toBe(15);
    expect(current().niches.map((n) => n.key)).toContain('crystalcut');
    expect(current().niches.find((n) => n.key === 'litham')).toMatchObject({ format: 'story', cadence: 'daily', count: 3 });
    expect(current().niches.find((n) => n.key === 'foodzoo')).toMatchObject({ format: 'set' });
    expect(current().niches.find((n) => n.key === 'crystalcut')).toMatchObject({ format: 'showcase', stills: true });
    expect(current().niches.find((n) => n.key === 'animedrift')).toMatchObject({ originality: 'fan-art' });
    expect(current().niches.find((n) => n.key === 'veggietale')).toMatchObject({ language: 'Hindi', narrator: 'hm_omega', cast: expect.stringMatching(/Aalu Mechanic/) });
    expect(ideaRows[0]).toMatchObject({ payload: { example: true, source: 'manual' } });

    const again = await service.importPack(YOUTUBE_CHANNELS_PACK.id, 'op');
    expect(again.added).toEqual([]);
    expect(again.examples).toBe(0);
    expect(current().niches).toHaveLength(15);
  });

  it('refuses a pack that would pass the 20-topic ceiling', async () => {
    const { service } = setup(Array.from({ length: 15 }, (_, i) => ({ key: `t${i}`, label: `T${i}` })));
    await expect(service.importPack(YOUTUBE_CHANNELS_PACK.id, 'op')).rejects.toThrow(/at most 20 topics/);
  });
});

describe('automating a topic', () => {
  it("installs the template with the topic filled in, a staggered daily schedule, and remembers the workflow", async () => {
    const { service, workflows, schedules, current } = setup([{ key: 'a', label: 'A' }, { key: 'glass', label: 'Glass fruit' }]);
    const result = await service.automate('glass', {}, 'op');
    expect(result).toMatchObject({ workflowId: 'wf-new', existing: false });
    const graph = workflows.create.mock.calls[0]![0].graph;
    expect(graph.nodes.find((n) => n.id === 'next')?.inputs['topicKey']).toEqual({ kind: 'literal', value: 'glass' });
    expect(workflows.create.mock.calls[0]![0].name).toBe('Glass fruit — daily video');
    expect(schedules.create.mock.calls[0]![1]).toMatchObject({ kind: 'DAILY', hour: 7, minute: 0, timezone: 'Asia/Kathmandu' });
    expect(current().niches.find((n) => n.key === 'glass')?.automationWorkflowId).toBe('wf-new');
  });

  it('installs the showcase template for a showcase topic — every scene from text, no last frame', async () => {
    const { service, workflows } = setup([{ key: 'zoo', label: 'Demo Kitchen', format: 'showcase' } as never]);
    await service.automate('zoo', {}, 'op');
    const graph = workflows.create.mock.calls[0]![0].graph as unknown as { nodes: Array<{ id: string; toolId: string }> };
    expect(graph.nodes.find((n) => n.id === 'scene4')?.toolId).toBe('apiwrapper.flow.text-to-video');
    expect(graph.nodes.some((n) => n.id === 'frame1')).toBe(false);
  });

  it('installs the set template for a set topic — one still, four scenes from it', async () => {
    const { service, workflows } = setup([{ key: 'zoo', label: 'Demo Kitchen', format: 'set' } as never]);
    await service.automate('zoo', {}, 'op');
    const graph = workflows.create.mock.calls[0]![0].graph as unknown as { nodes: Array<{ id: string; toolId: string }> };
    expect(graph.nodes.find((n) => n.id === 'set')?.toolId).toBe('apiwrapper.image');
    expect(graph.nodes.find((n) => n.id === 'scene3')?.toolId).toBe('apiwrapper.flow.image-to-video');
  });

  it('hands back the workflow a topic already has', async () => {
    const { service, workflows } = setup([{ key: 'glass', label: 'Glass fruit', automationWorkflowId: 'wf-old' }]);
    expect(await service.automate('glass', {}, 'op')).toMatchObject({ workflowId: 'wf-old', existing: true });
    expect(workflows.create).not.toHaveBeenCalled();
  });
});

describe('replacing everything with a pack', () => {
  it('cancels live runs, deletes every workflow, topic and idea, then imports and automates each channel', async () => {
    const { service, client, runs, workflows, schedules, current } = setup([{ key: 'old', label: 'Old topic' }]);
    Object.assign(client.workflow, { findMany: vi.fn(async () => [{ id: 'wf-a' }, { id: 'wf-b' }]) });
    Object.assign(client.contentIdea, { deleteMany: vi.fn(async () => ({ count: 4 })) });
    const research = vi.spyOn(service, 'researchNow').mockResolvedValue({ jobs: [] });
    schedules.listForWorkflow.mockResolvedValue([{ id: 'sch', enabled: true, hour: 6 } as never]);

    const result = await service.replaceWithPack(YOUTUBE_CHANNELS_PACK.id, 'op');

    expect(runs.cancel).toHaveBeenCalledWith('run-live');
    expect(workflows.removeMany).toHaveBeenCalledWith(['wf-a', 'wf-b']);
    expect(result).toMatchObject({ workflowsDeleted: 2, topicsDeleted: ['old'] });
    expect(result.automated).toHaveLength(15);
    expect(current().niches.map((n) => n.key)).not.toContain('old');
    expect(current().niches.every((n) => n.automationWorkflowId === 'wf-new')).toBe(true);
    expect(research).toHaveBeenCalled();
  });
});

describe('refreshing a pack', () => {
  it('rewrites the briefs, keeps the operator\'s schedule, and re-versions each automation in place', async () => {
    const { service, client, workflows, current } = setup([
      { key: 'foodzoo', label: 'Demo Kitchen', automationWorkflowId: 'wf-old', hourLocal: 9, direction: 'old brief' } as never,
      { key: 'mine', label: 'Mine', direction: 'my own' } as never,
    ]);
    const update = vi.fn(async () => ({}));
    Object.assign(workflows, { update });
    Object.assign(client.contentIdea, { updateMany: vi.fn(async () => ({ count: 1 })), update: vi.fn(async () => ({})) });

    const result = await service.refreshPack(YOUTUBE_CHANNELS_PACK.id, 'op');

    expect(result).toMatchObject({ updated: ['foodzoo'], workflows: ['wf-old'], examples: 1 });
    const zoo = current().niches.find((n) => n.key === 'foodzoo')!;
    expect(zoo).toMatchObject({ format: 'set', hourLocal: 9, automationWorkflowId: 'wf-old' });
    expect(zoo.direction).toMatch(/four different animals/);
    expect(current().niches.find((n) => n.key === 'mine')?.direction).toBe('my own');
    // The same workflow, a new version — the schedule and history stay.
    const [id, patch] = update.mock.calls[0] as unknown as [string, { graph: { nodes: Array<{ id: string; inputs: Record<string, unknown> }> } }];
    expect(id).toBe('wf-old');
    expect(patch.graph.nodes.find((n) => n.id === 'set')).toBeDefined();
    expect(patch.graph.nodes.find((n) => n.id === 'next')?.inputs['topicKey']).toEqual({ kind: 'literal', value: 'foodzoo' });
  });
});

describe('topicGraph', () => {
  it("applies a topic's switches: CrystalCut's stills and VeggieTale's narrator", () => {
    const pack = new Map(YOUTUBE_CHANNELS_PACK.topics.map((topic) => [topic.key, topic]));
    const crystal = pack.get('crystalcut')!;
    const glass = topicGraph(crystal.format, crystal.key, crystal).graph;
    expect(glass.nodes.some((node) => node.id === 'still1')).toBe(true);
    const veggie = pack.get('veggietale')!;
    const narrated = topicGraph(veggie.format, veggie.key, veggie).graph;
    expect(narrated.edges.filter((edge) => edge.target === 'review').map((edge) => edge.source)).toEqual(['captions']);
    expect(narrated.nodes.find((node) => node.id === 'next')?.inputs['topicKey']).toEqual({ kind: 'literal', value: 'veggietale' });
  });

  it("fills a narrator's Kokoro account with the lab's only one, and leaves a choice between two alone", () => {
    const veggie = YOUTUBE_CHANNELS_PACK.topics.find((topic) => topic.key === 'veggietale')!;
    const graph = withSoleAccounts(topicGraph(veggie.format, veggie.key, veggie).graph, (type) => (type === 'kokoro' ? ['kokoro-1'] : type === 'google-youtube' ? ['yt-1', 'yt-2'] : []));
    const voices = graph.nodes.filter((node) => node.toolId === 'tts.kokoro');
    expect(voices).toHaveLength(4);
    for (const voice of voices) expect(voice.inputs['account']).toEqual({ kind: 'literal', value: 'kokoro-1' });
  });

  // The operator, 2026-10-18: a channel's first video is approved by hand; then it posts on its own.
  it('posts nothing on its own while a topic is in review, and posts once it is auto', () => {
    const wild = YOUTUBE_CHANNELS_PACK.topics.find((topic) => topic.key === 'wildvista')!;
    const held = topicGraph(wild.format, wild.key, { ...wild, youtubeChannel: 'yt-1', facebookPage: 'fb-1', posting: 'review' }).graph;
    expect(held.nodes.some((node) => node.id === 'youtube' || node.id === 'facebook' || node.id === 'policy-review')).toBe(false);
    const auto = topicGraph(wild.format, wild.key, { ...wild, youtubeChannel: 'yt-1', facebookPage: 'fb-1', posting: 'auto' }).graph;
    expect(auto.nodes.filter((node) => ['youtube', 'facebook', 'policy-review'].includes(node.id))).toHaveLength(3);
  });

  // The operator, 2026-10-19: "why am I still getting the approval - it should be auto after I first approve".
  it('asks the phone nothing once a topic posts on its own, and holds only on a hold verdict', () => {
    const wild = YOUTUBE_CHANNELS_PACK.topics.find((topic) => topic.key === 'wildvista')!;
    const held = topicGraph(wild.format, wild.key, { ...wild, youtubeChannel: 'yt-1', facebookPage: 'fb-1', posting: 'review' }).graph;
    expect(held.nodes.some((node) => node.id === 'review')).toBe(true);
    const auto = topicGraph(wild.format, wild.key, { ...wild, youtubeChannel: 'yt-1', facebookPage: 'fb-1', posting: 'auto' }).graph;
    expect(auto.nodes.some((node) => node.id === 'review')).toBe(false);
    expect(auto.edges.some((edge) => edge.source === 'review' || edge.target === 'review')).toBe(false);
    // The hold runs only on a "hold" verdict: one inbound edge, conditional.
    const intoHold = auto.edges.filter((edge) => edge.target === 'policy-hold');
    expect(intoHold).toEqual([expect.objectContaining({ source: 'policy-review', when: ['hold'] })]);
  });

  // Every story is told like a reel: the place drawn once, beside the cast.
  it('draws a location map for every story topic, and keeps a narrated one in whole scenes', () => {
    for (const topic of YOUTUBE_CHANNELS_PACK.topics.filter((entry) => entry.format === 'story')) {
      const graph = topicGraph(topic.format, topic.key, topic).graph;
      expect(graph.nodes.some((node) => node.id === 'place'), topic.key).toBe(true);
      const stitch = graph.nodes.find((node) => node.id === 'stitch')!;
      expect(stitch.inputs['keepSeconds'] === undefined, topic.key).toBe(Boolean(topic.narrator));
    }
  });

  // The operator, 2026-10-04: the Shorts stay on Flow; particles are for the songs and lofi only.
  it('keeps every pack channel on Flow', () => {
    for (const topic of YOUTUBE_CHANNELS_PACK.topics) {
      expect(topic.visual, topic.key).toBeUndefined();
      const graph = topicGraph(topic.format, topic.key, topic).graph;
      expect(graph.nodes.some((node) => node.toolId.startsWith('apiwrapper.flow.')), topic.key).toBe(true);
    }
  });

  it('can still put a topic on particles when one asks for it', () => {
    const graph = topicGraph('showcase', 'test', { visual: 'particles', language: 'English' }).graph;
    expect(graph.nodes.filter((node) => node.toolId.startsWith('apiwrapper.flow.'))).toEqual([]);
  });

  it('renders every pack channel with Omni by default — no channel names another model', () => {
    for (const topic of YOUTUBE_CHANNELS_PACK.topics) expect(topic.videoModel, topic.key).toBeUndefined();
  });
});
