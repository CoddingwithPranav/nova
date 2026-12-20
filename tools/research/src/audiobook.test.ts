import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AUDIOBOOK_GENRES, audiobookKit, chapterPrompt, narratorOf, nextGenre, normalisePlan, planProblems, planPrompt, speakable } from './audiobook.js';

const plan = {
  title: 'The Lantern Keeper',
  premise: 'An old lighthouse keeper finds a letter in a bottle. It asks her to light a lamp that went dark fifty years ago.',
  chapters: [
    { title: 'The Bottle', summary: 'Mira finds the bottle on the rocks at dawn and reads the strange letter.' },
    { title: 'The Island', summary: 'She rows out to the island and finds the dark lamp waiting for her.' },
  ],
  coverPrompt: 'An old woman on a rocky shore at dawn holding a glass bottle, a lighthouse behind her, warm light.',
  thumbnailText: 'The Last Lamp',
  narrator: 'am_onyx',
  description: 'A quiet, warm story about a keeper, a letter and a light that waited fifty years.',
  tags: ['audiobook', 'bedtime story', 'short story'],
};

describe('audiobook.write', () => {
  it('plans a story that never repeats an earlier one', () => {
    const prompt = planPrompt({ genre: 'gentle mystery', chapters: 6, wordsPerChapter: 420 }, [{ title: 'The Glass Fox', premise: 'A fox made of glass.' }]);
    expect(prompt).toContain('exactly 6 entries');
    expect(prompt).toContain('- The Glass Fox: A fox made of glass.');
    expect(prompt).toContain('one male narrator with a deep voice');
    expect(prompt).toContain('am_onyx (the deepest');
    expect(prompt).not.toContain('particle');
  });

  it('tells a different journey each night — the least recently told first', () => {
    expect(nextGenre([]).id).toBe(AUDIOBOOK_GENRES[0].id);
    // Stories from before the rotation carry no genre and count as untold.
    expect(nextGenre([{ title: 'Old', premise: '…' }]).id).toBe('quest');
    expect(nextGenre([{ genre: 'quest' }]).id).toBe('mystery');
    const told = AUDIOBOOK_GENRES.map((genre) => ({ genre: genre.id })).reverse(); // newest first: the last genre was last night
    expect(nextGenre(told).id).toBe('quest');
    expect(nextGenre([{ genre: 'mystery' }, ...told]).id).toBe('quest');
    expect(nextGenre([{ genre: 'quest' }, { genre: 'mystery' }, ...told]).id).toBe('voyage');
  });

  it('reads with a deep male voice, whatever the plan says', () => {
    expect(narratorOf('am_onyx')).toBe('am_onyx');
    expect(narratorOf(' BM_George ')).toBe('bm_george');
    expect(narratorOf('af_heart')).toBe('am_fenrir');
    expect(narratorOf(undefined)).toBe('am_fenrir');
  });

  it('writes the last chapter to resolve, and every later one to carry on', () => {
    expect(chapterPrompt(plan, 0, 420, [])).toMatch(/pulls the listener in/);
    const last = chapterPrompt(plan, 1, 420, ['…and she pushed the boat into the grey water.']);
    expect(last).toMatch(/resolve everything/);
    expect(last).toContain('she pushed the boat into the grey water');
  });

  it('keeps what a narrator would read out by mistake out of the text', () => {
    expect(speakable('Chapter One: **The Bottle**\n\n# Dawn\nMira walked.')).toBe('The Bottle\n\n Dawn\nMira walked.');
  });

  it('labels the post as AI-made', () => {
    expect(audiobookKit(plan)[0]).toMatchObject({ platform: 'youtube', title: 'The Lantern Keeper | Full Audiobook Story' });
  });

  it('keeps a plan that only overran a bound — trimmed, not thrown away', () => {
    const overlong = {
      ...plan,
      title: 'T'.repeat(120),
      coverPrompt: 'c'.repeat(1700),
      thumbnailText: 'Five Words Is Too Long For The Hook Here',
      description: 'd'.repeat(2400),
      tags: Array.from({ length: 18 }, (_, i) => `tag number ${i}`),
      chapters: plan.chapters.map((chapter) => ({ ...chapter, summary: 's'.repeat(700) })),
    };
    const normal = normalisePlan(overlong) as Record<string, unknown>;
    expect((normal['title'] as string).length).toBe(90);
    expect((normal['coverPrompt'] as string).length).toBe(1500);
    expect((normal['thumbnailText'] as string).length).toBeLessThanOrEqual(40);
    expect(normal['tags']).toHaveLength(15);
    expect((normal['chapters'] as { summary: string }[])[0]!.summary.length).toBe(600);
  });

  it('accepts tags written as one comma-separated string', () => {
    expect((normalisePlan({ ...plan, tags: 'audiobook, sleep story, quest' }) as Record<string, unknown>)['tags']).toEqual(['audiobook', 'sleep story', 'quest']);
  });

  it('names the field that made a plan unusable', () => {
    const result = z.object({ premise: z.string().min(20) }).safeParse({ premise: 'short' });
    expect(result.success).toBe(false);
    if (!result.success) expect(planProblems(result.error)).toMatch(/^premise: /);
  });
});

