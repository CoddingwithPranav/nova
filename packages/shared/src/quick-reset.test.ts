import { describe, expect, it } from 'vitest';
import { isSafeLink, RESET_LIBRARY, fallbackReset, nextTopic, parseResetActivity, rankCategories, resetActivitySchema, resetXp } from './quick-reset.js';

describe('rankCategories', () => {
  it('follows the feeling first', () => {
    expect(rankCategories({ feeling: 'stressed', hour: 12, history: [] })[0]).toBe('mind');
    expect(rankCategories({ feeling: 'avoiding', hour: 12, history: [] })[0]).toBe('start');
    expect(rankCategories({ feeling: 'restless', hour: 12, history: [] })[0]).toBe('move');
  });

  it('leans to learning with no feeling, and never demands work when tired', () => {
    expect(rankCategories({ hour: 12, history: [] })[0]).toBe('learn');
    const tired = rankCategories({ feeling: 'tired', energy: 'low', hour: 22, history: [] });
    expect(tired[0]).toBe('mind');
    expect(tired.at(-1)).toBe('start');
  });

  it('learns from what helped and what did not', () => {
    const history = Array.from({ length: 6 }, () => ({ category: 'learn' as const, helpful: 'no' as const, completed: true, title: 'x', topic: null }));
    expect(rankCategories({ hour: 12, history })[0]).not.toBe('learn');
  });
});

describe('library and parsing', () => {
  it('ships only valid, startable activities in every category', () => {
    for (const activity of RESET_LIBRARY) expect(resetActivitySchema.safeParse(activity).success).toBe(true);
    for (const category of ['learn', 'mind', 'move', 'discover', 'start'] as const) {
      expect(RESET_LIBRARY.some((activity) => activity.category === category)).toBe(true);
    }
  });

  it('falls back within the time available and away from what was just shown', () => {
    const pick = fallbackReset(['mind'], 2, 0);
    expect(pick.category).toBe('mind');
    expect(pick.minutes).toBeLessThanOrEqual(2);
    expect(fallbackReset(['mind'], 2, 0, [pick.title]).title).not.toBe(pick.title);
  });

  it('repairs a loose AI reply and refuses an unusable one', () => {
    const repaired = parseResetActivity({ category: 'nonsense', title: 'Walk around the block', why: 'Fresh air helps.', minutes: '7', steps: ['Go outside'] }, 'move');
    expect(repaired).toMatchObject({ category: 'move', minutes: 7 });
    expect(parseResetActivity({ title: 'x' }, 'move')).toBeNull();
    expect(parseResetActivity(null, 'move')).toBeNull();
  });
});

describe('tracks and xp', () => {
  it('introduces a topic not yet learned', () => {
    expect(nextTopic(['Advanced JavaScript'], 'engineering', 0)).toBe('TypeScript');
  });

  it('rewards finishing, and more for a correct quiz', () => {
    expect(resetXp('learn', 5, 3)).toBeGreaterThan(resetXp('learn', 5, 0));
    expect(resetXp('mind', 2)).toBeGreaterThan(0);
  });
});

describe('isSafeLink', () => {
  it('allows http(s) and drops a script link from a lesson', () => {
    expect(isSafeLink('https://developer.mozilla.org')).toBe(true);
    expect(isSafeLink('javascript:alert(1)')).toBe(false);
    expect(isSafeLink('data:text/html,x')).toBe(false);
    const parsed = parseResetActivity(
      { category: 'learn', title: 'Closures', why: 'Useful.', minutes: 5, steps: ['Read'], lesson: { explanation: 'x', example: 'y', questions: [], challenge: 'z', source: { title: 'bad', url: 'javascript:alert(1)' } } },
      'learn',
    );
    expect(parsed?.lesson?.source).toBeUndefined();
  });
});
