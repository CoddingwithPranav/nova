import { z } from 'zod';
import { describeCron, matchesDay, parseCron } from './cron.js';
import { instantFromZoned, isValidTimeZone, zonedPartsAt } from './timezone.js';

/**
 * When a workflow should run, and the pure arithmetic that answers it.
 *
 * The schedule itself is a database row, not part of the graph
 * (docs/scheduling.md). What lives here is the contract both the API and the
 * worker validate against, and the one function that decides when a rule next
 * fires — pure, so every DST and weekday case is testable without a clock.
 */

export const SCHEDULE_KINDS = ['ONCE', 'INTERVAL', 'DAILY', 'WEEKLY', 'CRON', 'ROTATION'] as const;
export const scheduleKindSchema = z.enum(SCHEDULE_KINDS);
export type ScheduleKind = z.infer<typeof scheduleKindSchema>;

/** What `nextOccurrence` needs. A subset of the stored row. */
export interface ScheduleRule {
  kind: ScheduleKind;
  /** ONCE: the absolute instant. Timezone is irrelevant to it by construction. */
  runAt?: Date | null;
  /** INTERVAL: how many minutes between firings. */
  intervalMinutes?: number | null;
  /** DAILY and WEEKLY: wall-clock time in `timezone`. */
  hour?: number | null;
  minute?: number | null;
  /** WEEKLY: 0 = Sunday, matching `Date#getDay`. */
  weekday?: number | null;
  /** CRON: a five-field expression, evaluated in `timezone`. */
  cronExpression?: string | null;
  /** Any kind: weekdays (0 = Sunday) in `timezone` on which it never fires. */
  skipWeekdays?: readonly number[] | null;
  /**
   * ROTATION: `runAt` is the timetable's first slot and `intervalMinutes` the
   * gap between slots; this rule owns every `rotationSize`-th dealt slot,
   * starting at `rotationIndex`.
   */
  rotationIndex?: number | null;
  rotationSize?: number | null;
  timezone: string;
}

/**
 * The first firing strictly after `from`.
 *
 * Null when the rule can never fire again — a one-shot whose moment has
 * passed, which is how a spent `ONCE` schedule becomes inert.
 *
 * "Strictly after" matters: computing from `lastRunAt` with a `>=` comparison
 * would return the firing that just happened and the schedule would run in a
 * tight loop.
 */
export function nextOccurrence(rule: ScheduleRule, from: Date): Date | null {
  const skip = new Set(rule.skipWeekdays ?? []);
  if (skip.size >= 7) return null;
  if (rule.kind === 'ROTATION') return nextRotationSlot(rule, from, skip);
  // A weekly rule on a skipped day never fires; no need to walk to find out.
  if (rule.kind === 'WEEKLY' && skip.has(rule.weekday ?? 0)) return null;

  // A firing on a skipped day is passed over for the next one that is not.
  // Bounded: an hourly rule crosses a skipped day in 24 steps, a minutely
  // one in 1440, and a rule that only ever lands on skipped days (a WEEKLY
  // Saturday that skips Saturday) must answer null rather than loop.
  let candidate = nextUnfiltered(rule, from);
  for (let step = 0; candidate && skip.size > 0 && step < 2000; step += 1) {
    if (!skip.has(weekdayIn(candidate, rule.timezone))) return candidate;
    candidate = nextUnfiltered(rule, candidate);
  }
  return candidate && skip.size > 0 ? null : candidate;
}

function nextUnfiltered(rule: ScheduleRule, from: Date): Date | null {
  switch (rule.kind) {
    case 'ONCE':
      return rule.runAt && rule.runAt.getTime() > from.getTime() ? rule.runAt : null;

    case 'INTERVAL': {
      const minutes = rule.intervalMinutes ?? 0;
      if (minutes <= 0) return null;
      return new Date(from.getTime() + minutes * 60_000);
    }

    case 'DAILY':
      return nextWallClock(rule, from, null);

    case 'WEEKLY':
      return nextWallClock(rule, from, rule.weekday ?? 0);

    case 'CRON':
      return nextCron(rule, from);

    default:
      return null;
  }
}

/**
 * The next slot this seat of a timetable owns.
 *
 * Slots fall every `intervalMinutes` of real time from `runAt`; a slot on a
 * skipped weekday is not dealt to anyone, so the rotation pauses across it and
 * resumes with the next workflow in line rather than losing that one's turn.
 * Walks slot by slot from the anchor — every seat derives the same deal from
 * the same row fields, which is what keeps two seats from ever sharing a slot.
 * The anchor is rewritten each time the timetable is applied, so the walk is
 * bounded by the time since then; the cap is a guard, not a limit anyone meets.
 */
function nextRotationSlot(rule: ScheduleRule, from: Date, skip: Set<number>): Date | null {
  const anchor = rule.runAt?.getTime();
  const gap = (rule.intervalMinutes ?? 0) * 60_000;
  const size = rule.rotationSize ?? 0;
  const index = rule.rotationIndex ?? -1;
  if (anchor === undefined || gap <= 0 || size < 1 || index < 0 || index >= size) return null;
  if (!isValidTimeZone(rule.timezone)) return null;

  let dealt = 0;
  for (let slot = 0; slot < 1_000_000; slot += 1) {
    const at = anchor + slot * gap;
    if (skip.size > 0 && skip.has(weekdayIn(new Date(at), rule.timezone))) continue;
    if (dealt % size === index && at > from.getTime()) return new Date(at);
    dealt += 1;
  }
  return null;
}

const weekdayFormatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The weekday an instant falls on in a zone. Cached: a rotation asks thousands of times. */
function weekdayIn(instant: Date, timeZone: string): number {
  let formatter = weekdayFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' });
    weekdayFormatters.set(timeZone, formatter);
  }
  return WEEKDAY_INDEX[formatter.format(instant)] ?? 0;
}

/**
 * The next firing of a cron expression, in the schedule's own zone.
 *
 * Walks the calendar a day at a time and tries the expression's hours and
 * minutes within each — rather than stepping minute by minute, which would be
 * half a million iterations for a yearly schedule. The day step goes through
 * UTC midnight of the *date*, so a DST shift cannot skip or repeat a day.
 *
 * Bounded at 400 days: a valid expression that cannot fire — `0 0 30 2 *`, the
 * 30th of February — must answer null rather than loop.
 */
function nextCron(rule: ScheduleRule, from: Date): Date | null {
  if (!rule.cronExpression || !isValidTimeZone(rule.timezone)) return null;

  let cron;
  try {
    cron = parseCron(rule.cronExpression);
  } catch {
    // A malformed expression is rejected when it is saved. Reaching here means
    // a row predates a parser change, and a schedule that stops is better than
    // one that throws inside the dispatcher's loop.
    return null;
  }

  const local = zonedPartsAt(from, rule.timezone);
  let { year, month, day } = local;

  for (let attempt = 0; attempt < 400; attempt += 1) {
    // The weekday has to come from a real instant on that date, not from
    // arithmetic — which is why a candidate is built before the day is tested.
    const midday = instantFromZoned({ year, month, day, hour: 12, minute: 0 }, rule.timezone);
    const parts = zonedPartsAt(midday, rule.timezone);

    if (matchesDay(cron, { month: parts.month, day: parts.day, weekday: parts.weekday })) {
      for (const hour of cron.hours) {
        for (const minute of cron.minutes) {
          const candidate = instantFromZoned({ year, month, day, hour, minute }, rule.timezone);
          if (candidate.getTime() > from.getTime()) return candidate;
        }
      }
    }

    const nextDay = new Date(Date.UTC(year, month - 1, day + 1));
    year = nextDay.getUTCFullYear();
    month = nextDay.getUTCMonth() + 1;
    day = nextDay.getUTCDate();
  }

  return null;
}

/**
 * The next instant at which the zone shows the given wall-clock time, on an
 * allowed weekday.
 *
 * Walks forward a day at a time rather than computing an offset arithmetically,
 * because a day is not always 24 hours in a zone that observes DST — adding
 * 86,400,000 ms across a spring-forward boundary lands an hour late and then
 * stays wrong.
 */
function nextWallClock(rule: ScheduleRule, from: Date, weekday: number | null): Date | null {
  const hour = rule.hour ?? 0;
  const minute = rule.minute ?? 0;
  if (!isValidTimeZone(rule.timezone)) return null;

  // Start from the zone's own idea of today, not UTC's — they are different
  // dates for a good part of every day.
  const local = zonedPartsAt(from, rule.timezone);
  let year = local.year;
  let month = local.month;
  let day = local.day;

  // Eight tries: today, then the next seven days, which is enough to reach any
  // weekday. The bound also stops a malformed rule looping forever.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = instantFromZoned({ year, month, day, hour, minute }, rule.timezone);

    const onCorrectDay =
      weekday === null || zonedPartsAt(candidate, rule.timezone).weekday === weekday;

    if (onCorrectDay && candidate.getTime() > from.getTime()) return candidate;

    // Step to the next calendar day in the zone. Done through UTC midnight of
    // the *date* rather than by adding 24 hours to the candidate, so a DST
    // shift cannot skip or repeat a day.
    const nextDay = new Date(Date.UTC(year, month - 1, day + 1));
    year = nextDay.getUTCFullYear();
    month = nextDay.getUTCMonth() + 1;
    day = nextDay.getUTCDate();
  }

  return null;
}

/**
 * Where to resume a schedule whose window passed while the lab was down.
 *
 * Without this, an hourly schedule that missed a week of downtime would fire
 * 168 times in a row on restart, each one "catching up" on a moment that is no
 * longer interesting. `catchUp` opts into firing the missed occurrence once;
 * otherwise the schedule simply rejoins from now.
 */
export function resumeFrom(
  rule: ScheduleRule,
  missedAt: Date,
  now: Date,
  catchUp: boolean,
): Date | null {
  if (catchUp) return nextOccurrence(rule, missedAt);
  return nextOccurrence(rule, now);
}

/** A sentence describing the rule, for the workflow card. */
export function describeSchedule(rule: ScheduleRule): string {
  const time = `${String(rule.hour ?? 0).padStart(2, '0')}:${String(rule.minute ?? 0).padStart(2, '0')}`;
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  switch (rule.kind) {
    case 'ONCE':
      return rule.runAt ? `Once, at ${rule.runAt.toISOString()}` : 'Once (no time set)';
    case 'INTERVAL': {
      const minutes = rule.intervalMinutes ?? 0;
      if (minutes % 1440 === 0) return withSkips(`Every ${minutes / 1440} day(s)`, rule);
      if (minutes % 60 === 0) return withSkips(`Every ${minutes / 60} hour(s)`, rule);
      return withSkips(`Every ${minutes} minute(s)`, rule);
    }
    case 'DAILY':
      return withSkips(`Every day at ${time} ${rule.timezone}`, rule);
    case 'WEEKLY':
      return `Every ${days[rule.weekday ?? 0]} at ${time} ${rule.timezone}`;
    case 'CRON':
      return withSkips(`${describeCron(rule.cronExpression ?? '')} ${rule.timezone}`, rule);
    case 'ROTATION': {
      const gap = rule.intervalMinutes ?? 0;
      const every = gap % 60 === 0 ? `${gap / 60} h` : `${gap} min`;
      return withSkips(
        `Turn ${(rule.rotationIndex ?? 0) + 1} of ${rule.rotationSize ?? 0}, one run every ${every} ${rule.timezone}`,
        rule,
      );
    }
    default:
      return 'Unknown schedule';
  }
}

const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function withSkips(text: string, rule: ScheduleRule): string {
  const skip = [...new Set(rule.skipWeekdays ?? [])].sort((a, b) => a - b);
  return skip.length ? `${text}, never on ${skip.map((day) => SHORT_DAYS[day]).join(', ')}` : text;
}

// ─── API payloads ────────────────────────────────────────────────────────────

const baseScheduleSchema = z.object({
  name: z.string().min(1).max(120),
  /** Which trigger node receives the firing payload. Null runs the whole graph. */
  nodeId: z.string().min(1).nullable().default(null),
  kind: scheduleKindSchema,
  runAt: z.iso.datetime().optional(),
  intervalMinutes: z.number().int().min(1).max(525_600).optional(),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  weekday: z.number().int().min(0).max(6).optional(),
  cronExpression: z.string().min(1).max(120).optional(),
  skipWeekdays: z.array(z.number().int().min(0).max(6)).max(6).optional(),
  rotationIndex: z.number().int().min(0).max(999).optional(),
  rotationSize: z.number().int().min(1).max(1000).optional(),
  timezone: z
    .string()
    .default('UTC')
    .refine(isValidTimeZone, 'Not a recognised IANA timezone'),
  priority: z.number().int().min(1).max(10).default(5),
  /** Fire a missed occurrence once, rather than rejoining from now. */
  catchUp: z.boolean().default(false),
  enabled: z.boolean().default(true),
});

/**
 * Each kind needs different fields, and saying so here means the API rejects an
 * incomplete schedule instead of storing one that can never compute a next run.
 */
export const createScheduleSchema = baseScheduleSchema.superRefine((value, ctx) => {
  if (value.kind === 'ONCE' && !value.runAt) {
    ctx.addIssue({ code: 'custom', path: ['runAt'], message: 'A one-time schedule needs a date and time' });
  }
  if (value.kind === 'INTERVAL' && !value.intervalMinutes) {
    ctx.addIssue({
      code: 'custom',
      path: ['intervalMinutes'],
      message: 'An interval schedule needs a number of minutes',
    });
  }
  if ((value.kind === 'DAILY' || value.kind === 'WEEKLY') && value.hour === undefined) {
    ctx.addIssue({ code: 'custom', path: ['hour'], message: 'A daily or weekly schedule needs a time' });
  }
  if (value.kind === 'WEEKLY' && value.weekday === undefined) {
    ctx.addIssue({ code: 'custom', path: ['weekday'], message: 'A weekly schedule needs a weekday' });
  }
  if (value.kind === 'ROTATION') {
    if (!value.runAt || !value.intervalMinutes || value.rotationSize === undefined || value.rotationIndex === undefined) {
      ctx.addIssue({ code: 'custom', path: ['kind'], message: 'A rotation is set from the timetable on the Automation page' });
    } else if (value.rotationIndex >= value.rotationSize) {
      ctx.addIssue({ code: 'custom', path: ['rotationIndex'], message: 'The turn must be one of the rotation' });
    }
  }
  if (value.kind === 'CRON') {
    if (!value.cronExpression) {
      ctx.addIssue({
        code: 'custom',
        path: ['cronExpression'],
        message: 'A cron schedule needs an expression',
      });
    } else {
      // Parsed at save time, so a typo is a form error rather than a schedule
      // that silently never fires.
      try {
        parseCron(value.cronExpression);
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          path: ['cronExpression'],
          message: error instanceof Error ? error.message : 'Not a valid cron expression',
        });
      }
    }
  }
});
export type CreateScheduleInput = z.infer<typeof createScheduleSchema>;

/**
 * An edit carries only what changed. `.partial()` alone keeps each field's
 * `.default()`, so a PATCH of `{hour, minute}` came back with the timezone
 * reset to UTC (and would have switched a paused schedule back on): fifteen
 * daily schedules moved to 22:30 landed at 04:00 IST on nova (2026-10-04).
 * Every field here is optional and none has a default.
 */
export const updateScheduleSchema = z.object({
  name: baseScheduleSchema.shape.name.optional(),
  nodeId: z.string().min(1).nullable().optional(),
  kind: scheduleKindSchema.optional(),
  runAt: baseScheduleSchema.shape.runAt,
  intervalMinutes: baseScheduleSchema.shape.intervalMinutes,
  hour: baseScheduleSchema.shape.hour,
  minute: baseScheduleSchema.shape.minute,
  weekday: baseScheduleSchema.shape.weekday,
  cronExpression: baseScheduleSchema.shape.cronExpression,
  skipWeekdays: baseScheduleSchema.shape.skipWeekdays,
  rotationIndex: baseScheduleSchema.shape.rotationIndex,
  rotationSize: baseScheduleSchema.shape.rotationSize,
  timezone: z.string().refine(isValidTimeZone, 'Not a recognised IANA timezone').optional(),
  priority: z.number().int().min(1).max(10).optional(),
  catchUp: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
export type UpdateScheduleInput = z.infer<typeof updateScheduleSchema>;

export const scheduleDtoSchema = z.object({
  id: z.string(),
  workflowId: z.string(),
  workflowName: z.string().optional(),
  name: z.string(),
  nodeId: z.string().nullable(),
  kind: scheduleKindSchema,
  runAt: z.iso.datetime().nullable(),
  intervalMinutes: z.number().nullable(),
  hour: z.number().nullable(),
  minute: z.number().nullable(),
  weekday: z.number().nullable(),
  cronExpression: z.string().nullable(),
  skipWeekdays: z.array(z.number()),
  rotationIndex: z.number().nullable(),
  rotationSize: z.number().nullable(),
  timezone: z.string(),
  priority: z.number(),
  catchUp: z.boolean(),
  enabled: z.boolean(),
  /** A sentence describing the rule, computed once on the server. */
  description: z.string(),
  nextRunAt: z.iso.datetime().nullable(),
  lastRunAt: z.iso.datetime().nullable(),
  lastRunId: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type ScheduleDto = z.infer<typeof scheduleDtoSchema>;

// ─── The timetable ───────────────────────────────────────────────────────────

/**
 * One rotation across many automations (Automation page → Timetable): a run
 * every `gapMinutes`, dealt to `workflowIds` in order, never on
 * `skipWeekdays`. Applying it rewrites each workflow's schedule as one seat.
 */
export const timetableSchema = z.object({
  workflowIds: z.array(z.string().min(1)).min(1).max(1000)
    .refine((ids) => new Set(ids).size === ids.length, 'A workflow may take only one turn'),
  gapMinutes: z.number().int().min(15).max(10_080),
  skipWeekdays: z.array(z.number().int().min(0).max(6)).max(6).default([]),
  /** The first slot. */
  startAt: z.iso.datetime(),
  timezone: z.string().refine(isValidTimeZone, 'Not a recognised IANA timezone'),
});
export type TimetableInput = z.infer<typeof timetableSchema>;
