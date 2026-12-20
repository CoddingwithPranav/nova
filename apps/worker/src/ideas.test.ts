import { describe, expect, it, vi } from 'vitest';
import { createIdeasRefresher } from './ideas-refresher.js';
import { ingestIdeasOutput, ingestReelInspireOutput } from './ideas-ingest.js';

/**
 * The topics pass: each topic on its cadence after its hour, gated on the
 * last attempt (the timing itself is `topicDue`, tested in `shared`); and the recording after completion that skips titles the
 * niche already holds — a dismissed idea is a tombstone.
 */

function fakePrisma(options: { settingsRow?: unknown; attempts?: Record<string, Date>; titles?: string[] } = {}) {
  const created: Array<Record<string, unknown>> = [];
  const inserted: Array<Record<string, unknown>> = [];
  return {
    created,
    inserted,
    client: {
      labSetting: { findMany: vi.fn(async () => (options.settingsRow ? [{ key: 'ideas', value: options.settingsRow }] : [])) },
      job: {
        findFirst: vi.fn(async (args: { where: { input?: { equals?: string } } }) => {
          const at = options.attempts?.[String(args.where.input?.equals)];
          return at ? { createdAt: at, id: 'job_old', status: 'COMPLETED' } : null;
        }),
        create: vi.fn(async (args: { data: Record<string, unknown> }) => {
          created.push(args.data);
          return { id: `job_${created.length}` };
        }),
        // `ingestReelInspireOutput`'s fallback lookup when the caller's own
        // `workflowRunId` isn't trusted — no workflow-run wiring in these
        // fixtures, so it resolves to nothing, same as an unset `workflowRunId`.
        findUnique: vi.fn(async () => ({ nodeRun: null })),
      },
      contentIdea: {
        findMany: vi.fn(async () => (options.titles ?? []).map((title) => ({ title }))),
        createMany: vi.fn(async (args: { data: Array<Record<string, unknown>> }) => {
          inserted.push(...args.data);
          return { count: args.data.length };
        }),
        findFirst: vi.fn(async (args: { where: { title: { equals: string } } }) =>
          (options.titles ?? []).some((title) => title.toLowerCase() === args.where.title.equals.toLowerCase())
            ? { status: 'NEW' }
            : null,
        ),
        create: vi.fn(async (args: { data: Record<string, unknown> }) => {
          inserted.push(args.data);
          return { id: `idea_${inserted.length}` };
        }),
      },
    },
  };
}

const at = (iso: string) => new Date(iso);

describe('the ideas refresher', () => {
  it('writes one Job per enabled, due niche with the titles already held as what to avoid', async () => {
    const prisma = fakePrisma({
      settingsRow: {
        niches: [
          { key: 'shiny', label: 'Shiny', niche: 'cute sparkle food', direction: 'MACRO' },
          { key: 'puppy', label: 'Puppy', niche: 'puppy life', enabled: false },
          { key: 'sabzi', label: 'Sabzi', niche: 'veg comedy', language: 'Hinglish' },
        ],
      },
      attempts: { sabzi: at('2026-09-19T00:00:00Z') },
      titles: ['The Chocolate Fountain Heist'],
    });
    const publish = vi.fn(async () => undefined);
    const refresher = createIdeasRefresher({ prisma: prisma.client as never, publish: publish as never, enabled: true });

    // One per pass: the sweep runs every minute, and three Antigravity
    // questions in one tick rate-limited the single account on the first
    // live run — every attempt of all three jobs hit the same cooldown.
    expect(await refresher.tick(at('2026-09-19T01:30:00Z'))).toBe(1);
    expect(prisma.created).toHaveLength(1);
    expect(prisma.created[0]).toMatchObject({
      toolId: 'ideas.research',
      priority: 8,
      input: { nicheKey: 'shiny', niche: 'cute sparkle food', direction: 'MACRO', count: 10, region: 'IN', language: 'English', avoid: 'The Chocolate Fountain Heist' },
    });
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ type: 'job.status', toolId: 'ideas.research', status: 'QUEUED' }));
  });

  it('queues the next due niche on the following pass, so the day\'s niches are spaced a minute apart', async () => {
    const prisma = fakePrisma({
      settingsRow: { niches: [{ key: 'shiny', label: 'Shiny', niche: 'cute sparkle food' }, { key: 'puppy', label: 'Puppy', niche: 'puppy life' }] },
    });
    const refresher = createIdeasRefresher({ prisma: prisma.client as never, publish: vi.fn(async () => undefined) as never, enabled: true });
    expect(await refresher.tick(at('2026-09-19T01:30:00Z'))).toBe(1);
    expect((prisma.created[0] as { input: { nicheKey: string } }).input.nicheKey).toBe('shiny');
    // The next pass sees shiny attempted and takes puppy.
    prisma.client.job.findFirst = vi.fn(async (args: { where: { input?: { equals?: string } } }) =>
      args.where.input?.equals === 'shiny' ? { createdAt: at('2026-09-19T01:30:00Z'), id: 'job_1', status: 'QUEUED' } : null,
    ) as never;
    expect(await refresher.tick(at('2026-09-19T01:31:00Z'))).toBe(1);
    expect((prisma.created[1] as { input: { nicheKey: string } }).input.nicheKey).toBe('puppy');
  });

  it('does nothing when switched off, and honours each topic\'s cadence', async () => {
    const off = fakePrisma({ settingsRow: { enabled: false, niches: [{ key: 'shiny', label: 'S', niche: 'cute sparkle food' }] } });
    const refresher = createIdeasRefresher({ prisma: off.client as never, publish: vi.fn(async () => undefined) as never, enabled: true });
    expect(await refresher.tick(at('2026-09-19T01:30:00Z'))).toBe(0);

    // Weekly, tried three days ago: not yet. Manual: never on its own. Daily, untried: now.
    const mixed = fakePrisma({
      settingsRow: {
        niches: [
          { key: 'weekly', label: 'W', niche: 'weekly topic', cadence: 'weekly' },
          { key: 'manual', label: 'M', niche: 'manual topic', cadence: 'manual' },
          { key: 'daily', label: 'D', niche: 'daily topic' },
        ],
      },
      attempts: { weekly: at('2026-09-16T01:30:00Z') },
    });
    const sweep = createIdeasRefresher({ prisma: mixed.client as never, publish: vi.fn(async () => undefined) as never, enabled: true });
    expect(await sweep.tick(at('2026-09-19T01:30:00Z'))).toBe(1);
    expect(mixed.created.map((c) => (c as { input: { nicheKey: string } }).input.nicheKey)).toEqual(['daily']);
  });
});

describe('recording the list', () => {
  it('inserts the new titles and skips those the niche already holds, case-insensitively', async () => {
    const prisma = fakePrisma({ titles: ['pearl pancakes'] });
    const line = await ingestIdeasOutput(prisma.client as never, {
      id: 'job_9',
      input: { nicheKey: 'shiny' },
      output: {
        ideas: [
          { title: 'Pearl Pancakes', hook: 'h', story: 's', emotion: 'cute', food: 'pancakes', payoff: 'p', loop: 'l', videoPrompt: 'v' },
          { title: 'Ramen in a Crystal Bowl', hook: 'Steam full of sparkles', story: 's', emotion: 'cozy', food: 'ramen', payoff: 'p', loop: 'l', videoPrompt: 'v' },
          { title: 'Ramen in a Crystal Bowl', hook: 'again', story: 's' },
          { title: '', hook: 'no title' },
        ],
      },
    });
    expect(line).toBe('1 new idea for shiny (2 already on the list)');
    expect(prisma.inserted).toEqual([
      expect.objectContaining({ nicheKey: 'shiny', title: 'Ramen in a Crystal Bowl', hook: 'Steam full of sparkles', jobId: 'job_9', payload: expect.objectContaining({ food: 'ramen' }) }),
    ]);
  });

  it('returns null for a job whose output is not a list', async () => {
    const prisma = fakePrisma();
    expect(await ingestIdeasOutput(prisma.client as never, { id: 'j', input: { nicheKey: 'shiny' }, output: { text: 'nope' } })).toBeNull();
    expect(prisma.client.contentIdea.createMany).not.toHaveBeenCalled();
  });
});

describe('recording a Reel-inspired idea', () => {
  it('writes one idea, tagged with its origin and the source URL for lineage only', async () => {
    const prisma = fakePrisma();
    const line = await ingestReelInspireOutput(prisma.client as never, {
      id: 'job_reel',
      input: { nicheKey: 'shiny', sourceUrl: 'https://instagram.com/reel/abc' },
      output: {
        title: 'Glass Fruit Bowl',
        hook: 'Watch closely',
        story: 'A bowl of glass fruit catches the light.',
        emotion: 'calm',
        food: 'fruit',
        payoff: 'it shatters, gently',
        loop: 'resets to the first frame',
        videoPrompt: 'glass fruit in warm light',
        styleBrief: 'warm light · a quick three-beat cut',
        analyzedBy: 'antigravity',
        screened: [],
      },
    });
    expect(line).toBe('Reel-inspired idea "Glass Fruit Bowl" added to shiny');
    expect(prisma.inserted).toEqual([
      expect.objectContaining({
        nicheKey: 'shiny',
        title: 'Glass Fruit Bowl',
        jobId: 'job_reel',
        payload: expect.objectContaining({ origin: 'reel-inspired', sourceUrl: 'https://instagram.com/reel/abc', styleBrief: 'warm light · a quick three-beat cut' }),
      }),
    ]);
    expect(prisma.inserted[0]).not.toHaveProperty('status', 'DISMISSED');
  });

  it('carries the suggested scene count, speaker mode and captions hint, and the source URL the tool itself passed through', async () => {
    const prisma = fakePrisma();
    await ingestReelInspireOutput(prisma.client as never, {
      id: 'job_reel',
      input: { nicheKey: 'shiny', sourceUrl: 'https://instagram.com/reel/abc' },
      output: {
        title: 'Glass Fruit Bowl',
        hook: 'Watch closely',
        videoPrompt: 'glass fruit in warm light',
        sourceUrl: 'https://instagram.com/reel/abc',
        suggestedSceneCount: 3,
        speakerMode: 'dialogue',
        captionsWanted: true,
      },
    });
    expect(prisma.inserted[0]).toMatchObject({
      payload: expect.objectContaining({
        sourceUrl: 'https://instagram.com/reel/abc',
        suggestedSceneCount: 3,
        speakerMode: 'dialogue',
        captionsWanted: true,
      }),
    });
  });

  it("copies the tool's contentType and graphicStyle onto the payload — automateFromReel picks its template from contentType", async () => {
    const prisma = fakePrisma();
    await ingestReelInspireOutput(prisma.client as never, {
      id: 'job_reel',
      input: { nicheKey: 'shiny', sourceUrl: 'https://instagram.com/reel/abc' },
      // The raw tool output, as `ideas.reel-inspire` returns it — not a payload.
      output: { title: 'Glass Fruit Bowl', hook: 'h', videoPrompt: 'v', contentType: 'showcase', graphicStyle: 'bold centered captions on every beat' },
    });
    const payload = (prisma.inserted[0] as { payload: Record<string, unknown> }).payload;
    expect(payload['contentType']).toBe('showcase');
    expect(payload['graphicStyle']).toBe('bold centered captions on every beat');
  });

  it('defaults contentType to story and graphicStyle to empty when the tool answered neither (or nonsense)', async () => {
    const prisma = fakePrisma();
    await ingestReelInspireOutput(prisma.client as never, {
      id: 'job_reel',
      input: { nicheKey: 'shiny' },
      output: { title: 'Glass Fruit Bowl', hook: 'h', videoPrompt: 'v', contentType: 'nonsense', graphicStyle: 42 },
    });
    const payload = (prisma.inserted[0] as { payload: Record<string, unknown> }).payload;
    expect(payload['contentType']).toBe('story');
    expect(payload['graphicStyle']).toBe('');
  });

  it('leaves the scene/speaker/caption hints null when the tool did not answer with them', async () => {
    const prisma = fakePrisma();
    await ingestReelInspireOutput(prisma.client as never, {
      id: 'job_reel',
      input: { nicheKey: 'shiny', sourceUrl: 'https://instagram.com/reel/abc' },
      output: { title: 'Glass Fruit Bowl', hook: 'h', videoPrompt: 'v' },
    });
    expect(prisma.inserted[0]).toMatchObject({
      payload: expect.objectContaining({ suggestedSceneCount: null, speakerMode: null, captionsWanted: null }),
    });
  });

  it('is filed DISMISSED when the tool itself flagged a refused cue, like a researched idea', async () => {
    const prisma = fakePrisma();
    await ingestReelInspireOutput(prisma.client as never, {
      id: 'job_reel',
      input: { nicheKey: 'shiny', sourceUrl: 'https://instagram.com/reel/abc' },
      output: { title: 'Risky idea', hook: 'h', videoPrompt: 'v', screened: ['weapons'] },
    });
    expect(prisma.inserted[0]).toMatchObject({ status: 'DISMISSED', payload: expect.objectContaining({ screened: ['weapons'] }) });
  });

  it('skips a title the niche already holds — the same tombstone rule', async () => {
    const prisma = fakePrisma({ titles: ['Glass Fruit Bowl'] });
    const line = await ingestReelInspireOutput(prisma.client as never, {
      id: 'job_reel',
      input: { nicheKey: 'shiny', sourceUrl: 'https://instagram.com/reel/abc' },
      output: { title: 'glass fruit bowl', hook: 'h', videoPrompt: 'v' },
    });
    expect(line).toContain('already in shiny');
    expect(prisma.client.contentIdea.create).not.toHaveBeenCalled();
  });

  it('is null without a nicheKey or a title', async () => {
    const prisma = fakePrisma();
    expect(await ingestReelInspireOutput(prisma.client as never, { id: 'j', input: {}, output: { title: 'T' } })).toBeNull();
    expect(await ingestReelInspireOutput(prisma.client as never, { id: 'j', input: { nicheKey: 'shiny' }, output: {} })).toBeNull();
  });
});
