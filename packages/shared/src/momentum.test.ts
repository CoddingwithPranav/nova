import { describe, expect, it } from 'vitest';
import {
  ACHIEVEMENTS,
  BONUS_ADVENTURES,
  CAREER_CAMPAIGN,
  MONTH_CHAPTERS,
  REGION_IDS,
  SKILL_TREES,
  STARTING_ROUTINE,
  START_XP,
  checkAnswer,
  companionMood,
  consistency,
  cumulativeGrowth,
  currentRun,
  dailyChallenge,
  dailyMomentum,
  dayCellState,
  earnedUnlocks,
  gapBeforeLatest,
  generateDay,
  levelOf,
  lifeBalance,
  meditationJourneyMinutes,
  needsSmallerTarget,
  newAchievements,
  regionStageOf,
  sm2Review,
  surpriseMe,
  weekStartOf,
  xpFor,
  type CommitmentLike,
  type DaySummary,
  type MomentumStats,
} from './momentum.js';

function commitment(overrides: Partial<CommitmentLike>): CommitmentLike {
  return {
    id: overrides.id ?? 'c',
    region: 'MIND',
    name: 'Meditation',
    icon: 'flower-2',
    easy: 'Breathe',
    normal: 'Meditate',
    challenge: 'Meditate long',
    easyMinutes: 1,
    normalMinutes: 3,
    challengeMinutes: 7,
    days: [0, 1, 2, 3, 4, 5, 6],
    slot: 'side',
    active: true,
    position: 0,
    ...overrides,
  };
}

function day(date: string, overrides: Partial<DaySummary> = {}): DaySummary {
  return { date, isRest: false, scheduled: 3, done: 0, started: 0, bonusDone: false, xp: 0, icons: [], ...overrides };
}

const zeroStats: MomentumStats = {
  questsDone: 0,
  meditations: 0,
  learningMinutes: 0,
  movementDays: 0,
  speakingSessions: 0,
  portfolioMissionsDone: 0,
  careerQuestsDone: 0,
  bossBattlesDone: 0,
  knowledgeDays: 0,
  memories: 0,
  jobApplications: 0,
  interviews: 0,
  returnedAfterGap: 0,
  level: 1,
  challengesDone: 0,
  pauses: 0,
};

describe('xp', () => {
  it('pays more for more effort, and the main quest most', () => {
    expect(xpFor('NORMAL', 10)).toBeGreaterThan(xpFor('EASY', 2));
    expect(xpFor('CHALLENGE', 20)).toBeGreaterThan(xpFor('NORMAL', 10));
    expect(xpFor('NORMAL', 25, 'MAIN')).toBeGreaterThan(xpFor('NORMAL', 25, 'SIDE'));
  });

  it('pays every finish more than merely starting', () => {
    expect(xpFor('EASY', 0)).toBeGreaterThan(START_XP);
  });

  it('caps minutes so a typo cannot buy a level', () => {
    expect(xpFor('CHALLENGE', 9000)).toBe(xpFor('CHALLENGE', 180));
  });
});

describe('levels and regions', () => {
  it('walks the eight titles and never goes below level 1', () => {
    expect(levelOf(0)).toMatchObject({ level: 1, title: 'The Beginning', progress: 0 });
    expect(levelOf(-50).level).toBe(1);
    expect(levelOf(300).title).toBe('The Explorer');
    expect(levelOf(16000)).toMatchObject({ level: 8, next: null, progress: 1 });
    expect(levelOf(600).progress).toBeCloseTo(0.5);
  });

  it('grows each region through six stages', () => {
    expect(regionStageOf(0)).toBe(0);
    expect(regionStageOf(100)).toBe(1);
    expect(regionStageOf(99999)).toBe(5);
  });
});

describe('generateDay', () => {
  const routine = [
    commitment({ id: 'career', region: 'CAREER', name: 'Learning', slot: 'main', days: [1, 2, 3, 4, 5], position: 0 }),
    commitment({ id: 'mind', position: 1 }),
    commitment({ id: 'happy', region: 'HAPPINESS', name: 'Fun', days: [6], position: 2 }),
    commitment({ id: 'off', active: false, position: 3 }),
  ];

  it('makes the main commitment the main quest on its days, plus sides and one bonus', () => {
    const monday = generateDay(routine, '2026-11-02', 'u1');
    expect(monday.map((quest) => quest.slot)).toEqual(['MAIN', 'SIDE', 'BONUS']);
    expect(monday[0]!.commitmentId).toBe('career');
    expect(monday.some((quest) => quest.commitmentId === 'off')).toBe(false);
  });

  it('promotes the first scheduled commitment when the main one is off today', () => {
    const saturday = generateDay(routine, '2026-11-07', 'u1');
    expect(saturday[0]).toMatchObject({ slot: 'MAIN', commitmentId: 'mind' });
    expect(saturday.map((quest) => quest.commitmentId)).toContain('happy');
  });

  it('gives a person the same bonus all day, from the library', () => {
    const a = generateDay(routine, '2026-11-02', 'u1').at(-1)!;
    const b = generateDay(routine, '2026-11-02', 'u1').at(-1)!;
    expect(a.title).toBe(b.title);
    expect(BONUS_ADVENTURES.map((bonus) => bonus.title)).toContain(a.title);
  });

  it('seeds a starting routine of a few commitments, never twenty', () => {
    expect(STARTING_ROUTINE.length).toBeLessThanOrEqual(5);
    expect(STARTING_ROUTINE.filter((seed) => seed.slot === 'main')).toHaveLength(1);
  });
});

describe('calendar cells', () => {
  const today = '2026-11-10';
  it('tells complete, partial, missed and rest apart', () => {
    expect(dayCellState(day('2026-11-08', { done: 3 }), '2026-11-08', today)).toBe('complete');
    expect(dayCellState(day('2026-11-08', { started: 1 }), '2026-11-08', today)).toBe('partial');
    expect(dayCellState(day('2026-11-08'), '2026-11-08', today)).toBe('missed');
    expect(dayCellState(day('2026-11-08', { isRest: true }), '2026-11-08', today)).toBe('rest');
  });

  it('never calls a day with nothing scheduled, or today, a miss', () => {
    expect(dayCellState(day('2026-11-08', { scheduled: 0 }), '2026-11-08', today)).toBe('empty');
    expect(dayCellState(day(today), today, today)).toBe('today');
    expect(dayCellState(undefined, '2026-11-12', today)).toBe('future');
  });
});

describe('progress', () => {
  const today = '2026-11-10';
  it('scores daily momentum honestly, rest as zero, today without its misses', () => {
    const series = dailyMomentum(
      [day('2026-11-08', { done: 2 }), day('2026-11-09', { isRest: true }), day(today, { done: 1 })],
      today,
    );
    expect(series.map((point) => point.value)).toEqual([1, 0, 1]);
  });

  it('never lets cumulative growth go down', () => {
    const growth = cumulativeGrowth(
      [
        { createdAt: '2026-11-01T09:00:00Z', amount: 20, region: 'MIND' },
        { createdAt: '2026-11-03T09:00:00Z', amount: 30, region: 'CAREER' },
      ],
      '2026-11-01',
      '2026-11-05',
    );
    const totals = growth.map((point) => point.total);
    expect(totals).toEqual([20, 20, 50, 50, 50]);
    for (let i = 1; i < totals.length; i += 1) expect(totals[i]).toBeGreaterThanOrEqual(totals[i - 1]!);
  });

  it('marks a strong week after a weak one as a recovery', () => {
    const days = [
      ...['2026-11-02', '2026-11-03'].map((date) => day(date, { done: 0 })),
      ...['2026-11-09', '2026-11-10'].map((date) => day(date, { done: 3 })),
    ];
    const weeks = consistency(days, 'week', today);
    expect(weeks).toHaveLength(2);
    expect(weeks[0]!.percent).toBe(0);
    expect(weeks[1]).toMatchObject({ percent: 100, recovered: true });
    expect(weekStartOf('2026-11-08')).toBe('2026-11-02');
  });

  it('balances life without negatives', () => {
    const balance = lifeBalance({ MIND: 50, CAREER: 100 });
    expect(balance.CAREER).toBe(1);
    expect(balance.MIND).toBe(0.5);
    expect(balance.HAPPINESS).toBe(0);
    expect(Object.keys(balance)).toEqual([...REGION_IDS]);
  });

  it('keeps a run through rest days and ignores an unfinished today', () => {
    const days = [day('2026-11-07', { done: 3 }), day('2026-11-08', { isRest: true }), day('2026-11-09', { started: 1 }), day(today)];
    expect(currentRun(days, today)).toBe(3);
  });
});

describe('achievements and unlocks', () => {
  it('awards what was earned, once', () => {
    const stats = { ...zeroStats, questsDone: 1, meditations: 1 };
    const first = newAchievements(stats, []).map((achievement) => achievement.key);
    expect(first).toEqual(expect.arrayContaining(['first-quest', 'first-meditation']));
    expect(newAchievements(stats, first)).toHaveLength(0);
  });

  it('celebrates coming back after a difficult stretch', () => {
    expect(gapBeforeLatest(['2026-11-01', '2026-11-02', '2026-11-08'])).toBe(5);
    expect(newAchievements({ ...zeroStats, returnedAfterGap: 5 }, []).map((a) => a.key)).toContain('comeback');
  });

  it('has unique keys and unlocks by level or achievement', () => {
    expect(new Set(ACHIEVEMENTS.map((a) => a.key)).size).toBe(ACHIEVEMENTS.length);
    expect(earnedUnlocks(1, [])).toContain('pet-fox');
    expect(earnedUnlocks(1, [])).not.toContain('pet-dragon');
    expect(earnedUnlocks(6, [])).toContain('pet-dragon');
    expect(earnedUnlocks(1, ['comeback'])).toContain('acc-scarf');
  });
});

describe('companion', () => {
  it('is never sad, whatever happened', () => {
    const moods = [0, 6, 12, 18, 23].map((hour) => companionMood({ doneToday: 0, startedToday: 0, allDone: false, hour }));
    for (const mood of moods) expect(['curious', 'calm', 'sleepy']).toContain(mood);
    expect(companionMood({ doneToday: 3, startedToday: 0, allDone: true, hour: 14 })).toBe('proud');
  });
});

describe('learning', () => {
  const now = new Date('2026-11-10T00:00:00Z');
  it('spaces reviews out and resets the interval on a lapse', () => {
    const first = sm2Review({ ease: 2.5, interval: 0, reps: 0 }, 5, now);
    expect(first.interval).toBe(1);
    const second = sm2Review(first, 4, now);
    expect(second.interval).toBe(6);
    const third = sm2Review(second, 4, now);
    expect(third.interval).toBeGreaterThan(6);
    const lapse = sm2Review(third, 1, now);
    expect(lapse).toMatchObject({ interval: 1, reps: 0 });
    expect(lapse.ease).toBeGreaterThanOrEqual(1.3);
  });

  it('follows the beginner meditation journey', () => {
    expect([0, 7, 14, 30, 90].map(meditationJourneyMinutes)).toEqual([3, 5, 7, 10, 12]);
  });

  it('rotates one challenge a day and checks answers loosely', () => {
    expect(dailyChallenge('2026-11-10').key).toBe(dailyChallenge('2026-11-10').key);
    expect(dailyChallenge('2026-11-10').key).not.toBe(dailyChallenge('2026-11-11').key);
    expect(checkAnswer({ answer: '"object"', choices: ['"object"'] }, 'Object')).toBe(true);
    expect(checkAnswer({ answer: '5' }, 'it is 5 of course')).toBe(true);
    expect(checkAnswer({ answer: '5' }, '10')).toBe(false);
  });
});

describe('surpriseMe', () => {
  it('returns one activity that fits the time and budget', () => {
    for (let seed = 0; seed < 20; seed += 1) {
      const pick = surpriseMe({ minutes: 5, budget: 'free' }, seed);
      expect(pick.minutes).toBeLessThanOrEqual(5);
      expect(pick.budget).toBe('free');
    }
  });

  it('relaxes rather than offering nothing', () => {
    expect(surpriseMe({ minutes: 1 }, 0)).toBeDefined();
  });
});

describe('coaching and content', () => {
  it('offers a smaller target after three misses of the last five', () => {
    expect(needsSmallerTarget(['missed', 'done', 'missed', 'missed'])).toBe(true);
    expect(needsSmallerTarget(['missed', 'done', 'done'])).toBe(false);
  });

  it('covers every month, eleven campaign milestones and the programming chain', () => {
    expect(Object.keys(MONTH_CHAPTERS)).toHaveLength(12);
    expect(CAREER_CAMPAIGN).toHaveLength(11);
    expect(SKILL_TREES.programming!.nodes.map((node) => node.key)).toEqual([
      'javascript',
      'typescript',
      'react',
      'nextjs',
      'node',
      'databases',
      'system-design',
      'ai-engineering',
    ]);
  });
});
