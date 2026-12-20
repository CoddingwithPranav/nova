import { describe, expect, it, vi } from 'vitest';
import { ideasReelInspireTool } from '@homelab/tool-reels';
import { probeReelDuration } from '@homelab/tool-reels';
import { IdeasService, reelTopicFields, topicGraph } from './ideas.service.js';

// `importFromReel` probes the Reel's own duration (a real yt-dlp network
// call) before building the graph, to size its scene count — never live in
// a unit test. `null` here exercises the fallback to the lab's ordinary
// fixed scene count, same as every other topic video.
vi.mock('@homelab/tool-reels', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeReelDuration: vi.fn(async () => null),
}));

/**
 * "Make something inspired by this Reel" (docs/ideas-studio.md addendum): an
 * ad-hoc workflow (saved, not a draft) — `media.import-url` fans out to `ffmpeg`
 * (frameGrid) and `ffmpeg` (extractAudio); the audio also feeds `stt.local`
 * for a transcript; frames, audio, transcript and the whole downloaded
 * video all feed `ideas.reel-inspire` (the video only for an optional,
 * best-effort Gemini whole-clip read — never required) — not a saved
 * automation. The idea itself lands once the worker ingests the completed
 * `ideas.reel-inspire` Job (`ingestReelInspireOutput`), outside this service.
 */
function setup(niches: Array<{ key: string }>, credentials: Array<{ id: string; type: string }> = []) {
  const settings = {
    get: vi.fn(async () => ({
      ideas: { niches: niches.map((n) => ({ niche: 'x', label: n.key, language: 'English', direction: '', originality: 'original', region: 'IN', enabled: true, cadence: 'daily', format: 'story', count: 3, ...n })) },
    })),
  };
  const workflows = {
    create: vi.fn(async (input: { name: string; graph: unknown }, _userId?: string, _options?: { draftForDays: number }) => ({ id: 'wf-reel', ...input })),
    run: vi.fn(async (id: string) => ({ runId: `run-${id}`, status: 'RUNNING', warnings: [] })),
  };
  const prisma = { client: { credential: { findFirst: vi.fn(async () => {
    const cred = credentials.find((c) => c.type === 'api-wrapper');
    return cred ? { id: cred.id } : null;
  }) } } };
  const service = new IdeasService(prisma as never, {} as never, settings as never, {} as never, workflows as never, {} as never, {} as never, {} as never);
  return { service, workflows, settings };
}

function extractInspireNode(workflows: ReturnType<typeof setup>['workflows']) {
  const [input] = workflows.create.mock.calls[0]!;
  const graph = input.graph as { nodes: Array<{ id: string; toolId: string; inputs: Record<string, unknown> }>; edges: Array<{ source: string; target: string }> };
  return graph.nodes.find((n) => n.id === 'inspire')!;
}

describe('importFromReel', () => {
  it('binds only fields ideas.reel-inspire really outputs, and hands its look to the sheet', async () => {
    const { service, workflows } = setup([]);
    await service.importFromReel(undefined, 'https://instagram.com/reel/abc', 'op');
    const graph = workflows.create.mock.calls[0]![0].graph as { nodes: Array<{ id: string; inputs: Record<string, unknown> }> };
    const outputs = Object.keys(ideasReelInspireTool.outputSchema.shape);
    const bindings: string[] = [];
    const walk = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const binding = value as { kind?: string; fromNode?: string; path?: string };
      if (binding.kind === 'binding' && binding.fromNode === 'inspire') bindings.push(binding.path!.split('.')[0]!);
      Object.values(value).forEach(walk);
    };
    graph.nodes.forEach((node) => walk(node.inputs));
    expect(bindings.filter((path) => !outputs.includes(path))).toEqual([]);
    const pkg = graph.nodes.find((n) => n.id === 'package')!;
    expect(pkg.inputs['cast']).toEqual({ kind: 'binding', fromNode: 'inspire', path: 'characterLook' });
  });

  it('builds the analysis graph as an ordinary (non-draft) workflow and runs it, returning the run id', async () => {
    const { service, workflows } = setup([{ key: 'shiny' }]);
    const result = await service.importFromReel('shiny', 'https://instagram.com/reel/abc', 'op');

    expect(result).toEqual({ workflowId: 'wf-reel', runId: 'run-wf-reel' });
    expect(workflows.create).toHaveBeenCalledTimes(1);
    const [input, userId, options] = workflows.create.mock.calls[0]!;
    expect(userId).toBe('op');
    // Not a draft: the run completes at delivery, so the draft sweeper would
    // delete a review still waiting on a human (timeoutHours: 0).
    expect(options).toBeUndefined();

    const graph = input.graph as { nodes: Array<{ id: string; toolId: string; inputs: Record<string, unknown> }>; edges: Array<{ source: string; target: string }> };
    const ids = graph.nodes.map((n) => n.id);
    // The five analysis nodes stay first and in order; the shot chain and review follow (asserted in the test below).
    expect(ids.slice(0, 5)).toEqual(['import', 'frames', 'audio', 'transcript', 'inspire']);
    expect(graph.nodes.find((n) => n.id === 'import')).toMatchObject({ toolId: 'media.import-url', inputs: { url: { kind: 'literal', value: 'https://instagram.com/reel/abc' } } });
    expect(graph.nodes.find((n) => n.id === 'frames')).toMatchObject({ toolId: 'ffmpeg', inputs: { operation: { kind: 'literal', value: 'frameGrid' } } });
    expect(graph.nodes.find((n) => n.id === 'audio')).toMatchObject({ toolId: 'ffmpeg', inputs: { operation: { kind: 'literal', value: 'extractAudio' } } });
    expect(graph.nodes.find((n) => n.id === 'transcript')).toMatchObject({ toolId: 'stt.local', inputs: { file: { kind: 'binding', fromNode: 'audio', path: 'file' } } });
    const inspire = graph.nodes.find((n) => n.id === 'inspire')!;
    expect(inspire.toolId).toBe('ideas.reel-inspire');
    expect(inspire.inputs['nicheKey']).toEqual({ kind: 'literal', value: 'shiny' });
    expect(inspire.inputs['frameGrid']).toEqual({ kind: 'binding', fromNode: 'frames', path: 'file' });
    expect(inspire.inputs['audioTrack']).toEqual({ kind: 'binding', fromNode: 'audio', path: 'file' });
    expect(inspire.inputs['transcript']).toEqual({ kind: 'binding', fromNode: 'transcript', path: 'text' });
    expect(inspire.inputs['video']).toEqual({ kind: 'binding', fromNode: 'import', path: 'video' });
    expect(inspire.inputs['gatewayCredentialId']).toEqual({ kind: 'literal', value: '' }); // unbound — left for the operator
    expect(inspire.inputs['durationSeconds']).toEqual({ kind: 'binding', fromNode: 'audio', path: 'durationSeconds' });
    // Every ffmpeg/stt node runs off the import chain, and all four feed the inspire node — the shot chain and review that follow are asserted below.
    const edgeKeys = graph.edges.map((e) => `${e.source}->${e.target}`);
    expect(edgeKeys).toEqual(
      expect.arrayContaining(['audio->inspire', 'audio->transcript', 'frames->inspire', 'import->audio', 'import->frames', 'import->inspire', 'transcript->inspire']),
    );

    expect(workflows.run).toHaveBeenCalledWith('wf-reel', { trigger: 'MANUAL' }, 'op');
  });

  it('generates the video and ends on a channel-aware review, never a plain terminal review', async () => {
    const { service, workflows } = setup([{ key: 'shiny' }]);
    await service.importFromReel('shiny', 'https://instagram.com/reel/abc', 'op');
    const [input] = workflows.create.mock.calls[0]!;
    const graph = input.graph as { nodes: Array<{ id: string; toolId: string; inputs: Record<string, unknown> }>; edges: Array<{ source: string; target: string }> };
    const ids = graph.nodes.map((n) => n.id);
    expect(ids).toContain('package');
    expect(ids).toContain('stitch');
    const review = graph.nodes.find((n) => n.id === 'reel-review')!;
    expect(review.toolId).toBe('approval.request');
    expect(review.inputs['context']).toEqual({ kind: 'literal', value: { kind: 'reel-approval', sourceUrl: 'https://instagram.com/reel/abc' } });
    // The cut reaches the review through the captions step, which passes it through when the source had none.
    expect(graph.edges.some((e) => e.target === 'captions' && e.source === 'stitch')).toBe(true);
    expect(graph.edges.some((e) => e.target === 'reel-review' && e.source === 'captions')).toBe(true);
    const captions = graph.nodes.find((n) => n.id === 'captions')!;
    expect(captions.inputs['captionsOptional']).toEqual({ kind: 'literal', value: true });
    const pkg = graph.nodes.find((n) => n.id === 'package')!;
    expect(pkg.inputs['captions']).toEqual({ kind: 'binding', fromNode: 'inspire', path: 'captionsWanted' });
    expect(pkg.inputs['point']).toEqual({ kind: 'binding', fromNode: 'inspire', path: 'point' });
    // No node has an outgoing edge from reel-review — a review with nothing after it ends the run (ADR 0016/0019).
    expect(graph.edges.some((e) => e.source === 'reel-review')).toBe(false);
  });

  it("draws the cast under a fresh reel-only series key, never the source topic's own (ADR 0035)", async () => {
    const { service, workflows } = setup([{ key: 'shiny' }]);
    await service.importFromReel('shiny', 'https://instagram.com/reel/abc', 'op');
    await service.importFromReel('shiny', 'https://instagram.com/reel/def', 'op');
    const seriesOf = (call: number) => {
      const graph = workflows.create.mock.calls[call]![0].graph as { nodes: Array<{ id: string; inputs: Record<string, { kind: string; value?: unknown }> }> };
      return graph.nodes.find((n) => n.id === 'character')!.inputs['series']!;
    };
    const first = seriesOf(0);
    expect(first.kind).toBe('literal');
    expect(first.value).toMatch(/^reel-[0-9a-f-]{10}$/);
    expect(first.value).not.toBe('shiny');
    // Two imports never share a sheet.
    expect(seriesOf(1).value).not.toBe(first.value);
  });

  it('binds a connected gateway account for the optional whole-video read', async () => {
    const { service, workflows } = setup([{ key: 'shiny' }], [{ id: 'cred-1', type: 'api-wrapper' }]);
    const result = await service.importFromReel('shiny', 'https://instagram.com/reel/abc', 'op');

    expect(result).toEqual({ workflowId: 'wf-reel', runId: 'run-wf-reel' });
    const inspire = extractInspireNode(workflows);
    expect(inspire.inputs['gatewayCredentialId']).toEqual({ kind: 'literal', value: 'cred-1' });
  });

  it('leaves it unbound when no gateway account is connected', async () => {
    const { service, workflows } = setup([{ key: 'shiny' }], []);
    const result = await service.importFromReel('shiny', 'https://instagram.com/reel/abc', 'op');

    expect(result).toEqual({ workflowId: 'wf-reel', runId: 'run-wf-reel' });
    const inspire = extractInspireNode(workflows);
    expect(inspire.inputs['gatewayCredentialId']).toEqual({ kind: 'literal', value: '' });
  });

  it('refuses an unknown topic rather than silently making one', async () => {
    const { service } = setup([{ key: 'shiny' }]);
    await expect(service.importFromReel('not-a-topic', 'https://instagram.com/reel/abc', 'op')).rejects.toThrow('not-a-topic');
  });
});

describe('reelTopicFields', () => {
  it('keeps the reel\'s look as the topic cast and asks for spoken lines when the source spoke', () => {
    const fields = reelTopicFields({ styleBrief: 'warm · quick', characterLook: '  Mira, a cute mango-girl in a yellow kurta.  ', speakerMode: 'dialogue', emotion: 'cheeky', language: 'Hindi' }, 'Mira');
    expect(fields.cast).toBe('Mira, a cute mango-girl in a yellow kurta.');
    expect(fields.direction).toContain('speaks on screen');
    expect(fields.direction).toContain('Hindi');
    expect(fields.direction).toContain('cheeky');
  });

  it('adds no look and no speech for a narrated reel without one', () => {
    const fields = reelTopicFields({ styleBrief: 'calm', speakerMode: 'narration' }, 'Calm');
    expect(fields.cast).toBeUndefined();
    expect(fields.direction).not.toContain('speaks');
  });
});

describe('a reel as long as its source', () => {
  it('sizes the import to the probed length, and keeps four scenes when the probe fails', async () => {
    vi.mocked(probeReelDuration).mockResolvedValueOnce(18);
    const { service, workflows } = setup([]);
    await service.importFromReel(undefined, 'https://instagram.com/reel/short', 'op');
    const graph = workflows.create.mock.calls[0]![0].graph as { nodes: Array<{ id: string; inputs: Record<string, unknown> }> };
    expect(graph.nodes.filter((n) => /^scene\d+$/.test(n.id))).toHaveLength(2);
    const pkg = graph.nodes.find((n) => n.id === 'package')!;
    expect(pkg.inputs['minTotalSeconds']).toEqual({ kind: 'literal', value: 16 });
    expect(pkg.inputs['maxTotalSeconds']).toEqual({ kind: 'literal', value: 18 });

    await service.importFromReel(undefined, 'https://instagram.com/reel/unknown', 'op');
    const fallback = workflows.create.mock.calls[1]![0].graph as { nodes: Array<{ id: string }> };
    expect(fallback.nodes.filter((n) => /^scene\d+$/.test(n.id))).toHaveLength(4);
  });

  it('carries the length and captions onto the topic', () => {
    const fields = reelTopicFields({ styleBrief: 'quick', sourceSeconds: 22.4, captionsWanted: true, graphicStyle: 'bold centred captions', point: 'the cat outsmarts the dog' }, 'Cat');
    expect(fields).toMatchObject({ seconds: 22, captions: true, captionLook: 'bold centred captions' });
    expect(fields.direction).toContain('the cat outsmarts the dog');
    expect(reelTopicFields({ styleBrief: 'quick', captionsWanted: false }, 'Cat')).toMatchObject({ seconds: undefined, captions: undefined });
  });

  it('builds a topic\'s episodes at its length, captioned before they post', () => {
    const { graph } = topicGraph('story', 'reel-x', { seconds: 22, captions: true, captionLook: 'bottom subtitles', youtubeChannel: 'yt-1' });
    expect(graph.nodes.filter((n) => /^scene\d+$/.test(n.id))).toHaveLength(3);
    expect(graph.nodes.some((n) => n.id === 'captions')).toBe(true);
    const plain = topicGraph('story', 'plain', {}).graph;
    expect(plain.nodes.filter((n) => /^scene\d+$/.test(n.id))).toHaveLength(4);
    expect(plain.nodes.some((n) => n.id === 'captions')).toBe(false);
  });
});
