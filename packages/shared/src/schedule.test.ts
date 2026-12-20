import { describe, expect, it } from 'vitest';
import { describeSchedule, nextOccurrence, resumeFrom, updateScheduleSchema, type ScheduleRule } from './schedule.js';
import { instantFromZoned, isValidTimeZone, offsetMinutesAt, zonedPartsAt } from './timezone.js';

const at = (iso: string) => new Date(iso);

describe('ONCE', () => {
  const rule = (runAt: string): ScheduleRule => ({
    kind: 'ONCE',
    runAt: at(runAt),
    timezone: 'UTC',
  });

  it('fires at its moment when that is still ahead', () => {
    expect(nextOccurrence(rule('2026-09-01T09:00:00Z'), at('2026-08-27T10:00:00Z'))).toEqual(
      at('2026-09-01T09:00:00Z'),
    );
  });

  it('is spent once its moment has passed', () => {
    // Null is what makes a one-shot inert: nothing to store as nextRunAt, so
    // it never matches the dispatcher's query again.
    expect(nextOccurrence(rule('2026-08-01T09:00:00Z'), at('2026-08-27T10:00:00Z'))).toBeNull();
  });

  it('does not re-fire at exactly its own moment', () => {
    // "Strictly after" matters: computing from lastRunAt with >= would return
    // the firing that just happened, and the schedule would loop.
    const moment = '2026-09-01T09:00:00Z';
    expect(nextOccurrence(rule(moment), at(moment))).toBeNull();
  });

  it('is null with no time set at all', () => {
    expect(nextOccurrence({ kind: 'ONCE', timezone: 'UTC' }, at('2026-08-27T10:00:00Z'))).toBeNull();
  });
});

describe('INTERVAL', () => {
  const rule = (minutes: number): ScheduleRule => ({
    kind: 'INTERVAL',
    intervalMinutes: minutes,
    timezone: 'UTC',
  });

  it('adds the interval to the reference point', () => {
    expect(nextOccurrence(rule(15), at('2026-08-27T10:00:00Z'))).toEqual(
      at('2026-08-27T10:15:00Z'),
    );
    expect(nextOccurrence(rule(1440), at('2026-08-27T10:00:00Z'))).toEqual(
      at('2026-08-28T10:00:00Z'),
    );
  });

  it('is unaffected by DST, because an interval counts real time', () => {
    // A 24-hour interval across a spring-forward boundary is 24 hours, and the
    // wall-clock time it lands on shifts by an hour. That is correct: "every
    // 24 hours" is not "every day at the same time" — DAILY is for that.
    const before = at('2026-03-28T12:00:00Z');
    expect(nextOccurrence(rule(1440), before)).toEqual(at('2026-03-29T12:00:00Z'));
  });

  it('refuses a nonsensical interval rather than looping', () => {
    expect(nextOccurrence(rule(0), at('2026-08-27T10:00:00Z'))).toBeNull();
    expect(nextOccurrence(rule(-5), at('2026-08-27T10:00:00Z'))).toBeNull();
  });
});

describe('DAILY', () => {
  const rule = (hour: number, minute: number, timezone = 'UTC'): ScheduleRule => ({
    kind: 'DAILY',
    hour,
    minute,
    timezone,
  });

  it('fires later today when the time has not passed', () => {
    expect(nextOccurrence(rule(18, 30), at('2026-08-27T10:00:00Z'))).toEqual(
      at('2026-08-27T18:30:00Z'),
    );
  });

  it('rolls to tomorrow when today is already past', () => {
    expect(nextOccurrence(rule(9, 0), at('2026-08-27T10:00:00Z'))).toEqual(
      at('2026-08-28T09:00:00Z'),
    );
  });

  it('does not re-fire at exactly its own moment', () => {
    expect(nextOccurrence(rule(9, 0), at('2026-08-27T09:00:00Z'))).toEqual(
      at('2026-08-28T09:00:00Z'),
    );
  });

  it('uses the zone\'s calendar day, not UTC\'s', () => {
    // 22:00 UTC is already the 28th in Kolkata (UTC+5:30), so "09:00 daily"
    // must resolve against the 28th, not the 27th.
    const next = nextOccurrence(rule(9, 0, 'Asia/Kolkata'), at('2026-08-27T22:00:00Z'));
    // 09:00 IST on the 28th is 03:30 UTC.
    expect(next).toEqual(at('2026-08-28T03:30:00Z'));
  });

  it('holds the wall-clock time across a spring-forward boundary', () => {
    // Europe/Berlin goes to summer time on 2026-03-29. 09:00 must stay 09:00
    // local — the instant moves by an hour, which is the whole point.
    const before = nextOccurrence(rule(9, 0, 'Europe/Berlin'), at('2026-03-28T10:00:00Z'));
    const after = nextOccurrence(rule(9, 0, 'Europe/Berlin'), at('2026-03-29T00:00:00Z'));

    expect(before).toEqual(at('2026-03-29T07:00:00Z'));
    expect(zonedPartsAt(before!, 'Europe/Berlin')).toMatchObject({ hour: 9, minute: 0 });
    expect(zonedPartsAt(after!, 'Europe/Berlin')).toMatchObject({ hour: 9, minute: 0 });
  });

  it('holds the wall-clock time across an autumn fall-back boundary', () => {
    // 2026-10-25 in Berlin. The naive "add 86,400,000 ms" lands an hour early
    // and then stays wrong for six months.
    const next = nextOccurrence(rule(9, 0, 'Europe/Berlin'), at('2026-10-24T10:00:00Z'));
    expect(zonedPartsAt(next!, 'Europe/Berlin')).toMatchObject({ hour: 9, minute: 0 });
  });

  it('resolves a time that does not exist to the first real moment after it', () => {
    // Clocks jump 02:00 → 03:00 in Berlin on 2026-03-29, so 02:30 never
    // happens. Firing at 03:30 is better than not firing that day at all.
    const next = nextOccurrence(
      { kind: 'DAILY', hour: 2, minute: 30, timezone: 'Europe/Berlin' },
      at('2026-03-28T23:00:00Z'),
    );
    const parts = zonedPartsAt(next!, 'Europe/Berlin');
    expect(parts.hour).toBe(3);
    expect(parts.minute).toBe(30);
  });

  it('handles midnight, which some ICU builds render as hour 24', () => {
    const next = nextOccurrence(rule(0, 0), at('2026-08-27T10:00:00Z'));
    expect(next).toEqual(at('2026-08-28T00:00:00Z'));
  });

  it('works in a half-hour-offset zone', () => {
    // Asia/Kolkata is UTC+5:30. A whole-hour assumption puts this 30 minutes out.
    const next = nextOccurrence(rule(6, 0, 'Asia/Kolkata'), at('2026-08-27T10:00:00Z'));
    expect(next).toEqual(at('2026-08-28T00:30:00Z'));
  });

  it('refuses an unusable timezone rather than firing at the wrong time', () => {
    expect(nextOccurrence(rule(9, 0, 'Mars/Olympus'), at('2026-08-27T10:00:00Z'))).toBeNull();
  });
});

describe('WEEKLY', () => {
  const rule = (weekday: number, hour = 9, timezone = 'UTC'): ScheduleRule => ({
    kind: 'WEEKLY',
    weekday,
    hour,
    minute: 0,
    timezone,
  });

  it('finds the next matching weekday', () => {
    // 2026-08-27 is a Thursday. The next Monday (1) is the 31st.
    const next = nextOccurrence(rule(1), at('2026-08-27T10:00:00Z'));
    expect(next).toEqual(at('2026-08-31T09:00:00Z'));
  });

  it('fires later the same day when the time has not passed', () => {
    // Thursday (4) at 18:00, asked at 10:00 on a Thursday.
    const next = nextOccurrence(rule(4, 18), at('2026-08-27T10:00:00Z'));
    expect(next).toEqual(at('2026-08-27T18:00:00Z'));
  });

  it('rolls a full week when today matches but the time has gone', () => {
    const next = nextOccurrence(rule(4, 9), at('2026-08-27T10:00:00Z'));
    expect(next).toEqual(at('2026-09-03T09:00:00Z'));
  });

  it('numbers Sunday as 0, matching Date#getDay', () => {
    // A different convention would need translating at every boundary, and the
    // translation gets forgotten exactly once.
    const next = nextOccurrence(rule(0), at('2026-08-27T10:00:00Z'));
    expect(next!.getUTCDay()).toBe(0);
    expect(next).toEqual(at('2026-08-30T09:00:00Z'));
  });

  it('matches the weekday in the schedule\'s zone, not UTC', () => {
    // 2026-08-30T20:00Z is Sunday in UTC but already Monday in Kolkata.
    // A Monday schedule must see Monday.
    const next = nextOccurrence(rule(1, 9, 'Asia/Kolkata'), at('2026-08-30T20:00:00Z'));
    expect(zonedPartsAt(next!, 'Asia/Kolkata').weekday).toBe(1);
  });

  it('finds every weekday within a week', () => {
    for (let weekday = 0; weekday < 7; weekday += 1) {
      const next = nextOccurrence(rule(weekday), at('2026-08-27T10:00:00Z'));
      expect(next).not.toBeNull();
      expect(next!.getUTCDay()).toBe(weekday);
      // And never more than a week away.
      expect(next!.getTime() - at('2026-08-27T10:00:00Z').getTime()).toBeLessThanOrEqual(
        8 * 24 * 60 * 60 * 1000,
      );
    }
  });
});

describe('resumeFrom — downtime', () => {
  const hourly: ScheduleRule = { kind: 'INTERVAL', intervalMinutes: 60, timezone: 'UTC' };
  const missed = at('2026-08-20T10:00:00Z');
  const now = at('2026-08-27T10:00:00Z');

  it('rejoins from now by default, rather than replaying a week of firings', () => {
    // The failure this prevents: an hourly schedule firing 168 times in a row
    // after a week of downtime, each one catching up on a moment nobody cares
    // about any more.
    expect(resumeFrom(hourly, missed, now, false)).toEqual(at('2026-08-27T11:00:00Z'));
  });

  it('fires the missed occurrence once when catch-up is on', () => {
    expect(resumeFrom(hourly, missed, now, true)).toEqual(at('2026-08-20T11:00:00Z'));
  });
});

describe('describeSchedule', () => {
  it('reads as a sentence for each kind', () => {
    expect(describeSchedule({ kind: 'DAILY', hour: 9, minute: 5, timezone: 'UTC' })).toBe(
      'Every day at 09:05 UTC',
    );
    expect(
      describeSchedule({ kind: 'WEEKLY', weekday: 1, hour: 9, minute: 0, timezone: 'UTC' }),
    ).toBe('Every Monday at 09:00 UTC');
    expect(describeSchedule({ kind: 'INTERVAL', intervalMinutes: 30, timezone: 'UTC' })).toBe(
      'Every 30 minute(s)',
    );
  });

  it('reduces an interval to its largest natural unit', () => {
    expect(describeSchedule({ kind: 'INTERVAL', intervalMinutes: 120, timezone: 'UTC' })).toBe(
      'Every 2 hour(s)',
    );
    expect(describeSchedule({ kind: 'INTERVAL', intervalMinutes: 2880, timezone: 'UTC' })).toBe(
      'Every 2 day(s)',
    );
  });
});

describe('timezone helpers', () => {
  it('validates by constructor, so aliases work', () => {
    // The documented trap: Intl.supportedValuesOf('timeZone') omits
    // Asia/Kolkata on this build.
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('Asia/Calcutta')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Nowhere/Real')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });

  it('measures an offset rather than assuming one per zone', () => {
    // Berlin is +60 in winter and +120 in summer. A lookup table gets one wrong.
    expect(offsetMinutesAt(at('2026-01-15T12:00:00Z'), 'Europe/Berlin')).toBe(60);
    expect(offsetMinutesAt(at('2026-07-15T12:00:00Z'), 'Europe/Berlin')).toBe(120);
    expect(offsetMinutesAt(at('2026-07-15T12:00:00Z'), 'Asia/Kolkata')).toBe(330);
  });

  it('round-trips a wall-clock time through an instant and back', () => {
    for (const zone of ['UTC', 'Europe/Berlin', 'Asia/Kolkata', 'America/New_York']) {
      for (const iso of ['2026-01-15', '2026-07-15']) {
        const [year, month, day] = iso.split('-').map(Number);
        const instant = instantFromZoned(
          { year: year!, month: month!, day: day!, hour: 14, minute: 30 },
          zone,
        );
        expect(zonedPartsAt(instant, zone)).toMatchObject({ hour: 14, minute: 30 });
      }
    }
  });
});

describe('ROTATION', () => {
  // 2026-10-02 is a Friday; Saturday 10-03 is skipped.
  const seat = (index: number, size = 3): ScheduleRule => ({
    kind: 'ROTATION',
    runAt: at('2026-10-02T18:00:00Z'),
    intervalMinutes: 120,
    rotationIndex: index,
    rotationSize: size,
    skipWeekdays: [6],
    timezone: 'UTC',
  });

  const firings = (rule: ScheduleRule, count: number) => {
    const out: string[] = [];
    let from = at('2026-10-02T17:00:00Z');
    for (let i = 0; i < count; i += 1) {
      const next = nextOccurrence(rule, from)!;
      out.push(next.toISOString());
      from = next;
    }
    return out;
  };

  it('deals slots round-robin, two hours apart, with no two seats sharing one', () => {
    const all = [0, 1, 2].flatMap((index) => firings(seat(index), 4));
    expect(new Set(all).size).toBe(all.length);
    expect(firings(seat(0), 2)).toEqual(['2026-10-02T18:00:00.000Z', '2026-10-04T00:00:00.000Z']);
  });

  it('never fires on a skipped day, and resumes with the next in line', () => {
    const all = [0, 1, 2].flatMap((index) => firings(seat(index), 6)).sort();
    expect(all.some((iso) => iso.startsWith('2026-10-03'))).toBe(false);
    // Friday's slots: 18:00 seat 0, 20:00 seat 1, 22:00 seat 2 → Sunday 00:00 is seat 0 again.
    expect(all.slice(0, 4)).toEqual([
      '2026-10-02T18:00:00.000Z',
      '2026-10-02T20:00:00.000Z',
      '2026-10-02T22:00:00.000Z',
      '2026-10-04T00:00:00.000Z',
    ]);
    expect(nextOccurrence(seat(0), at('2026-10-02T18:00:00Z'))).toEqual(at('2026-10-04T00:00:00Z'));
  });

  it('describes itself', () => {
    expect(describeSchedule(seat(1))).toBe('Turn 2 of 3, one run every 2 h UTC, never on Sat');
  });
});

describe('skipWeekdays on other kinds', () => {
  it('moves a daily firing past a skipped Saturday', () => {
    const rule: ScheduleRule = { kind: 'DAILY', hour: 9, minute: 0, skipWeekdays: [6], timezone: 'UTC' };
    expect(nextOccurrence(rule, at('2026-10-02T10:00:00Z'))).toEqual(at('2026-10-04T09:00:00Z'));
  });

  it('answers null for a rule that only lands on skipped days', () => {
    const rule: ScheduleRule = { kind: 'WEEKLY', hour: 9, minute: 0, weekday: 6, skipWeekdays: [6], timezone: 'UTC' };
    expect(nextOccurrence(rule, at('2026-10-02T10:00:00Z'))).toBeNull();
  });
});

describe('editing a schedule', () => {
  it('changes only what it is given — never the timezone, never switching a paused one on', () => {
    expect(updateScheduleSchema.parse({ hour: 22, minute: 30 })).toEqual({ hour: 22, minute: 30 });
  });
});
