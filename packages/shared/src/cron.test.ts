import { describe, expect, it } from 'vitest';
import { CronParseError, describeCron, matchesDay, parseCron } from './cron.js';
import { nextOccurrence } from './schedule.js';

describe('parseCron', () => {
  it('reads the five ordinary fields', () => {
    expect(parseCron('30 9 * * 1')).toMatchObject({
      minutes: [30],
      hours: [9],
      daysOfWeek: [1],
    });
  });

  it('reads ranges, lists and steps', () => {
    expect(parseCron('0,30 * * * *').minutes).toEqual([0, 30]);
    expect(parseCron('0 9-17 * * *').hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(parseCron('*/15 * * * *').minutes).toEqual([0, 15, 30, 45]);
    expect(parseCron('0 0-23/6 * * *').hours).toEqual([0, 6, 12, 18]);
  });

  it('reads a bare value with a step as "from here onwards"', () => {
    // `5/15` is what people write and what every implementation does.
    expect(parseCron('5/15 * * * *').minutes).toEqual([5, 20, 35, 50]);
  });

  it('reads month and weekday names', () => {
    expect(parseCron('0 0 1 jan *').months).toEqual([1]);
    expect(parseCron('0 0 * * mon-fri').daysOfWeek).toEqual([1, 2, 3, 4, 5]);
  });

  it('treats 7 as Sunday, which most people write', () => {
    expect(parseCron('0 0 * * 7').daysOfWeek).toEqual([0]);
  });

  it('expands the shorthand aliases', () => {
    expect(parseCron('@daily')).toMatchObject({ minutes: [0], hours: [0] });
    expect(parseCron('@hourly').hours).toHaveLength(24);
  });

  it('rejects an expression that is not five fields', () => {
    expect(() => parseCron('* * *')).toThrow(CronParseError);
    expect(() => parseCron('* * * * * *')).toThrow(/five fields/);
  });

  it('rejects values outside a field’s range', () => {
    expect(() => parseCron('60 * * * *')).toThrow(CronParseError);
    expect(() => parseCron('0 24 * * *')).toThrow(CronParseError);
    expect(() => parseCron('0 0 0 * *')).toThrow(CronParseError);
  });

  it('rejects a backwards range and a nonsense step', () => {
    expect(() => parseCron('0 17-9 * * *')).toThrow(CronParseError);
    expect(() => parseCron('*/0 * * * *')).toThrow(CronParseError);
  });
});

describe('matchesDay', () => {
  it('requires both day fields when only one is restricted', () => {
    const cron = parseCron('0 0 15 * *');
    expect(matchesDay(cron, { month: 8, day: 15, weekday: 3 })).toBe(true);
    expect(matchesDay(cron, { month: 8, day: 16, weekday: 3 })).toBe(false);
  });

  it('matches either day field when both are restricted', () => {
    // The classic trap. `0 9 1 * 1` is "the 1st, and every Monday" — not
    // "Mondays that fall on the 1st", which would fire about twice a year.
    const cron = parseCron('0 9 1 * 1');
    expect(matchesDay(cron, { month: 8, day: 1, weekday: 3 })).toBe(true);
    expect(matchesDay(cron, { month: 8, day: 24, weekday: 1 })).toBe(true);
    expect(matchesDay(cron, { month: 8, day: 24, weekday: 3 })).toBe(false);
  });

  it('honours the month field', () => {
    expect(matchesDay(parseCron('0 0 * jan *'), { month: 2, day: 1, weekday: 1 })).toBe(false);
  });
});

describe('nextOccurrence for a cron rule', () => {
  const rule = (cronExpression: string, timezone = 'UTC') =>
    ({ kind: 'CRON' as const, cronExpression, timezone });

  it('finds the next firing later the same day', () => {
    const next = nextOccurrence(rule('30 9 * * *'), new Date('2026-08-28T06:00:00Z'));
    expect(next?.toISOString()).toBe('2026-08-28T09:30:00.000Z');
  });

  it('rolls to tomorrow once today’s has passed', () => {
    const next = nextOccurrence(rule('30 9 * * *'), new Date('2026-08-28T10:00:00Z'));
    expect(next?.toISOString()).toBe('2026-08-29T09:30:00.000Z');
  });

  it('is strictly after, so a schedule cannot re-fire itself', () => {
    // Computing from `lastRunAt` with `>=` would return the firing that just
    // happened, and the schedule would run in a tight loop.
    const at = new Date('2026-08-28T09:30:00Z');
    expect(nextOccurrence(rule('30 9 * * *'), at)?.toISOString()).toBe(
      '2026-08-29T09:30:00.000Z',
    );
  });

  it('finds the next matching weekday', () => {
    // 2026-08-28 is a Friday; the next Monday is the 31st.
    const next = nextOccurrence(rule('0 9 * * 1'), new Date('2026-08-28T12:00:00Z'));
    expect(next?.toISOString()).toBe('2026-08-31T09:00:00.000Z');
  });

  it('resolves the wall-clock time in the schedule’s own zone', () => {
    // 09:00 in Kathmandu is UTC+05:45, which is not a whole number of hours —
    // exactly the case a UTC-based cron library gets wrong.
    const next = nextOccurrence(
      rule('0 9 * * *', 'Asia/Kathmandu'),
      new Date('2026-08-28T00:00:00Z'),
    );
    expect(next?.toISOString()).toBe('2026-08-28T03:15:00.000Z');
  });

  it('keeps the wall-clock time across a DST change', () => {
    // Berlin leaves summer time on 2026-10-25. A schedule that fires at 09:00
    // must still fire at 09:00 the next day, not at 08:00 or 10:00.
    const before = nextOccurrence(
      rule('0 9 * * *', 'Europe/Berlin'),
      new Date('2026-10-24T12:00:00Z'),
    );
    const after = nextOccurrence(
      rule('0 9 * * *', 'Europe/Berlin'),
      new Date('2026-10-26T00:00:00Z'),
    );
    expect(before?.toISOString()).toBe('2026-10-25T08:00:00.000Z');
    expect(after?.toISOString()).toBe('2026-10-26T08:00:00.000Z');
  });

  it('handles several firings a day, in order', () => {
    const at = new Date('2026-08-28T09:10:00Z');
    expect(nextOccurrence(rule('0,30 9 * * *'), at)?.toISOString()).toBe(
      '2026-08-28T09:30:00.000Z',
    );
  });

  it('answers null for an expression that can never fire', () => {
    // The 30th of February. It must answer null rather than loop for ever.
    expect(nextOccurrence(rule('0 0 30 2 *'), new Date('2026-08-28T00:00:00Z'))).toBeNull();
  });

  it('answers null for a malformed expression rather than throwing', () => {
    // A row can predate a parser change, and a schedule that stops is better
    // than one that throws inside the dispatcher's loop.
    expect(nextOccurrence(rule('not a cron'), new Date())).toBeNull();
    expect(nextOccurrence({ kind: 'CRON', timezone: 'UTC' }, new Date())).toBeNull();
  });
});

describe('describeCron', () => {
  it('describes the common shapes and never throws', () => {
    expect(describeCron('* * * * *')).toMatch(/Every minute/);
    expect(describeCron('15 * * * *')).toMatch(/Hourly at :15/);
    expect(describeCron('garbage')).toContain('garbage');
  });
});
