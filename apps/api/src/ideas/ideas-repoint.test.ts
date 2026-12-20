import { describe, expect, it, vi } from 'vitest';
import { ideaNicheSchema, type IdeaNiche } from '@homelab/shared';
import { IdeasService, topicGraph } from './ideas.service.js';

/**
 * "Change this channel's idea from a reel" (docs/ideas-studio.md): approving
 * the reel's review re-points an existing topic — same workflow, same
 * channels and schedules — and archives the old idea rather than deleting it.
 */

const gelee: IdeaNiche = ideaNicheSchema.parse({
  key: 'gelee-magic',
  label: 'GeleeMagic',
  niche: 'Glowing jelly desserts sliced open',
  direction: 'Crystal-clear jelly, macro lens',
  format: 'showcase',
  cast: 'Old cast',
  stills: true,
  youtubeChannel: 'yt-gelee',
  facebookPage: 'fb-gelee',
  posting: 'auto',
  hourLocal: 9,
  automationWorkflowId: 'wf-gelee',
});

function setup(topic: IdeaNiche = gelee) {
  let section = { timeZone: 'Asia/Kolkata', count: 3, enabled: true, hourLocal: 6, niches: [topic] as IdeaNiche[] };
  const idea = {
    id: 'idea-reel',
    nicheKey: 'gelee-magic',
    title: 'The cat who runs a noodle stall',
    payload: { origin: 'reel-inspired', styleBrief: 'deadpan · quick cuts', contentType: 'story', sourceUrl: 'https://instagram.com/reel/xyz', genre: 'funny', motionBeats: 'slow push, sudden spill' },
  };
  const prisma = {
    client: {
      contentIdea: {
        findUnique: vi.fn(async () => idea),
        updateMany: vi.fn(async () => ({ count: 4 })),
        update: vi.fn(async () => idea),
      },
      workflow: { findUnique: vi.fn(async () => ({ id: 'wf-gelee' })) },
      credential: { findMany: vi.fn(async () => [{ id: 'yt-gelee', type: 'youtube-studio' }, { id: 'fb-gelee', type: 'facebook-studio' }]) },
      job: { findFirst: vi.fn(async () => null) },
    },
  };
  const settings = {
    get: vi.fn(async () => ({ ideas: section })),
    update: vi.fn(async (patch: { ideas: typeof section }) => {
      for (const niche of patch.ideas.niches) ideaNicheSchema.parse(niche);
      section = patch.ideas;
    }),
  };
  const workflows = { update: vi.fn(async () => ({})), create: vi.fn() };
  const service = new IdeasService(prisma as never, { emit: vi.fn() } as never, settings as never, {} as never, workflows as never, {} as never, {} as never, {} as never);
  return { service, prisma, workflows, current: () => section.niches[0]! };
}

describe('re-pointing a topic from a reel', () => {
  it("takes the reel's idea and keeps the channel's own settings", async () => {
    const { service, current } = setup();
    await service.repointTopicFromReel('gelee-magic', 'idea-reel', 'op', { seriesKey: 'reel-0a1b2c3d4e', cast: 'A grey tabby cat in a red apron', sourceUrl: 'https://instagram.com/reel/xyz' });
    const topic = current();
    expect(topic).toMatchObject({
      key: 'gelee-magic',
      label: 'GeleeMagic',
      niche: 'deadpan · quick cuts',
      format: 'story',
      series: 'reel-0a1b2c3d4e',
      cast: 'A grey tabby cat in a red apron',
      youtubeChannel: 'yt-gelee',
      facebookPage: 'fb-gelee',
      posting: 'auto',
      hourLocal: 9,
      automationWorkflowId: 'wf-gelee',
    });
    expect(topic.direction).toContain('Genre: funny');
    // What belonged to the old idea goes with it.
    expect(topic.stills).toBeUndefined();
  });

  it('archives the old idea on the topic, newest first', async () => {
    const { service, current } = setup();
    await service.repointTopicFromReel('gelee-magic', 'idea-reel', 'op', { sourceUrl: 'https://instagram.com/reel/xyz' });
    expect(current().previous).toEqual([
      expect.objectContaining({ label: 'GeleeMagic', niche: 'Glowing jelly desserts sliced open', format: 'showcase', cast: 'Old cast', reelUrl: 'https://instagram.com/reel/xyz' }),
    ]);
  });

  it("dismisses the old queue and keeps the reel's idea as the topic's example", async () => {
    const { service, prisma } = setup();
    const result = await service.repointTopicFromReel('gelee-magic', 'idea-reel', 'op');
    expect(prisma.client.contentIdea.updateMany).toHaveBeenCalledWith({
      where: { nicheKey: 'gelee-magic', status: { in: ['NEW', 'SAVED'] }, id: { not: 'idea-reel' } },
      data: { status: 'DISMISSED' },
    });
    expect(prisma.client.contentIdea.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'idea-reel' }, data: expect.objectContaining({ nicheKey: 'gelee-magic', status: 'SAVED', payload: expect.objectContaining({ example: true }) }) }),
    );
    expect(result.dismissed).toBe(4);
  });

  it('re-versions the same workflow rather than creating one', async () => {
    const { service, workflows } = setup();
    const result = await service.repointTopicFromReel('gelee-magic', 'idea-reel', 'op', { seriesKey: 'reel-0a1b2c3d4e' });
    expect(result.workflowId).toBe('wf-gelee');
    expect(workflows.create).not.toHaveBeenCalled();
    expect(workflows.update).toHaveBeenCalledWith('wf-gelee', expect.objectContaining({ description: expect.stringContaining('New idea from') }));
    const graph = (workflows.update.mock.calls[0] as unknown as [string, { graph: { nodes: Array<{ toolId: string; inputs: Record<string, unknown> }> } }])[1].graph;
    const sheets = graph.nodes.filter((node) => node.toolId === 'apiwrapper.character');
    // The cast sheet and the location map, both under the reel's key.
    expect(sheets.length).toBe(2);
    for (const sheet of sheets) expect(sheet.inputs['series']).toEqual({ kind: 'literal', value: 'reel-0a1b2c3d4e' });
  });

  it('caps the archive at five', async () => {
    const old = { label: 'x', niche: 'old niche', direction: '', format: 'story' as const, changedAt: '2026-10-01T00:00:00.000Z' };
    const { service, current } = setup({ ...gelee, previous: [old, old, old, old, old] });
    await service.repointTopicFromReel('gelee-magic', 'idea-reel', 'op');
    expect(current().previous).toHaveLength(5);
    expect(current().previous?.[0]?.label).toBe('GeleeMagic');
  });
});

describe('a topic graph without a series', () => {
  it('binds the cast sheet to the topic key, as before', () => {
    const graph = topicGraph('story', 'plain', {}).graph;
    const sheet = graph.nodes.find((node) => node.id === 'character')!;
    expect(sheet.inputs['series']).toMatchObject({ kind: 'binding', path: 'topicKey' });
  });
});
