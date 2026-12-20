import { describe, expect, it, vi } from 'vitest';
import { noMemory, type ToolContext } from '@homelab/tool-sdk';
import type * as Antigravity from '@homelab/antigravity';

// The node asks Antigravity in-process rather than over `ctx.http`, so there
// is no request to intercept — the transport is the seam, and this test is
// about the series memory either side of it.
const asked: string[] = [];
let reply = '';
vi.mock('@homelab/antigravity', async (importOriginal) => ({
  ...(await importOriginal<typeof Antigravity>()),
  askAntigravity: async (_ctx: unknown, input: { prompt: string }) => {
    asked.push(input.prompt);
    return {
      text: reply,
      thoughts: null,
      accountId: 'acct',
      requestedModel: 'gemini-flash',
      effectiveModel: 'gemini-flash',
      finishReason: 'STOP',
      usage: null,
      providerMs: 1,
    };
  },
}));
import { promptFor, recapOf, type SeriesContext } from './idea.js';
import { ideaTool, seriesScope } from './index.js';

const base = { theme: 'Aloo ki shaadi', tone: 'funny', durationSeconds: 32, aspect: '9:16', format: 'story' as const, sceneCount: 4 };

const earlier: SeriesContext = {
  name: 'Sabzi Squad',
  episode: 3,
  mode: 'next-part',
  previously: [
    { episode: 1, title: 'Aloo ki shaadi Part 1', recap: 'Aloo announced he would marry Samosa; Mirchi fainted.' },
    { episode: 2, title: 'Mirchi ka badla Part 2', recap: 'Mirchi hid the samosa in the fridge; it ended with Tamatar crying at the door.' },
  ],
};

describe('a series episode', () => {
  it('is told what happened so far and asked for the next part', () => {
    const prompt = promptFor({ ...base, series: earlier });
    expect(prompt).toContain('episode 3 of the running series "Sabzi Squad"');
    expect(prompt).toContain('Episode 2, "Mirchi ka badla Part 2": Mirchi hid the samosa');
    expect(prompt).toMatch(/NEXT PART of this story: pick up where episode 2 ended/);
    expect(prompt).toMatch(/Do not repeat an earlier episode's situation/);
    // The title stands alone; the part number goes in the description, where
    // a viewer who has not seen parts 1–2 is not put off before pressing play.
    expect(prompt).toContain('The "title" does NOT contain "Part 3"');
    expect(prompt).toContain('Put "Part 3" as the first words of "captionYoutube"');
    expect(prompt).toContain('"recap"');
  });

  it('asks a standalone episode never to repeat one, and not to number itself', () => {
    const prompt = promptFor({ ...base, series: { ...earlier, mode: 'new-episode' } });
    expect(prompt).toMatch(/new, self-contained story with the same cast/);
    expect(prompt).not.toContain('Part 3');
  });

  it('sets up a first episode for the ones after it', () => {
    const prompt = promptFor({ ...base, series: { ...earlier, episode: 1, previously: [] } });
    expect(prompt).toMatch(/first episode: set up a situation later episodes can carry on from/);
  });

  it('leaves a prompt with no series exactly as it was', () => {
    expect(promptFor(base)).not.toMatch(/running series|"recap"/);
  });
});

describe('recapOf', () => {
  const idea = { title: 'T', script: 's', scenes: [{ prompt: 'p', line: 'Aloo: hi', durationSeconds: 8 }] };
  it("reads the model's recap", () => {
    expect(recapOf('{"title":"T","recap":"Aloo married Samosa."}', idea)).toBe('Aloo married Samosa.');
  });
  it('falls back to the title and the lines when it wrote none', () => {
    expect(recapOf('{"title":"T"}', idea)).toBe('T: Aloo: hi');
  });
});

describe('the series memory, through the node', () => {
  it('names one scope for one series however it is typed', () => {
    expect(seriesScope('Sabzi Squad')).toBe('series:sabzi-squad');
    expect(seriesScope('  sabzi   squad ')).toBe('series:sabzi-squad');
  });

  it('reads the earlier episodes, numbers this one after them, and remembers it', async () => {
    asked.length = 0;
    reply = JSON.stringify({
      title: 'Samosa ki vidaai Part 3', hook: 'h', script: 'Aloo: bye', caption: 'c', tags: 'a,b', thumbnailPrompt: 't',
      videoPrompt: 'v', negativePrompt: 'n', musicPrompt: 'm', styleGuide: 'CAST',
      scenes: [1, 2, 3, 4].map((n) => ({ prompt: `scene ${n}`, line: `Aloo: line ${n}` })),
      recap: 'Samosa left for her vidaai; Aloo chased the auto.',
    });
    const memory = noMemory([
      { value: { episode: 1, title: 'Part 1', recap: 'r1' }, createdAt: '2026-09-12T00:00:00Z' },
      { value: { episode: 2, title: 'Part 2', recap: 'r2' }, createdAt: '2026-09-13T00:00:00Z' },
    ]);
    const append = vi.spyOn(memory, 'append');
    const ctx = {
      jobId: 'j', workflowRunId: 'r', nodeId: 'story', assignedCredentialId: 'gw',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      signal: new AbortController().signal,
      reportProgress: vi.fn(async () => undefined),
      memory,
      credentials: { get: async () => ({ refreshToken: 'rt' }) },
    } as unknown as ToolContext;

    const input = ideaTool.inputSchema.parse({ ...base, cast: 'CAST', speech: 'dialogue', series: 'Sabzi Squad' });
    const result = (await ideaTool.execute(input, ctx)) as { output: { episode: number; recap: string } };

    expect(asked[0]).toContain('episode 3 of the running series "Sabzi Squad"');
    expect(asked[0]).toContain('Episode 2, "Part 2": r2');
    expect(result.output.episode).toBe(3);
    expect(result.output.recap).toBe('Samosa left for her vidaai; Aloo chased the auto.');
    expect(append).toHaveBeenCalledWith('series:sabzi-squad', {
      episode: 3,
      title: 'Samosa ki vidaai Part 3',
      recap: 'Samosa left for her vidaai; Aloo chased the auto.',
      experiment: '',
    });
  });
});

describe('growth inputs', () => {
  it('carries the lessons, one trend rule and exactly one experiment into the prompt', () => {
    const prompt = promptFor({
      theme: 'Aloo ki shaadi',
      tone: 'funny',
      durationSeconds: 32,
      aspect: '9:16',
      format: 'story',
      learnings: 'KEEP: open on Mirchi shouting. STOP: slow kitchen establishing shots. EXPERIMENT: end on a cliffhanger question.',
      trends: 'Saiyaara hook step; "POV: desi wedding" format',
    });
    expect(prompt).toContain('the very first second shows the most striking moment');
    expect(prompt).toContain('KEEP: open on Mirchi shouting');
    expect(prompt).toContain('Use ONE of these only if it fits the cast');
    expect(prompt).toContain('Try exactly ONE thing differently');
    expect(prompt).toContain('"experiment" — one sentence, in English, naming the single thing this episode tries differently');
  });

  it('asks for an experiment even with nothing learned yet, so the first episode can be judged', () => {
    const prompt = promptFor({ theme: 't', tone: 'funny', durationSeconds: 30, aspect: '9:16' });
    expect(prompt).toContain('"experiment" — one sentence, in English: the one thing about this piece worth measuring');
    expect(prompt).not.toContain('What this channel');
  });
});
