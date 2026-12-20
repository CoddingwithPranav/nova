/**
 * A five-field cron expression, parsed.
 *
 * `minute hour day-of-month month day-of-week`, the ordinary Vixie fields.
 * Written here rather than taken from a library for one reason: this schedule
 * system is timezone-aware, and almost every cron package computes in UTC or in
 * the process's local zone. A schedule that fires at 09:00 Asia/Kathmandu has to
 * keep firing at 09:00 through a DST change somewhere else in the world, and
 * that means walking the calendar in the target zone — which the existing
 * `nextWallClock` already does correctly and a library would not.
 *
 * Supported per field: `*`, `5`, `1-5`, `1,3,5`, a step such as `*` with `/15`, `1-20/2`, and names
 * for months and weekdays.
 */

export class CronParseError extends Error {}

export interface CronExpression {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  /**
   * Whether both day fields were restricted.
   *
   * The classic trap: when day-of-month **and** day-of-week are both set,
   * standard cron matches a day satisfying **either**, not both. `0 9 1 * 1`
   * is "the 1st, and every Monday" — not "Mondays that fall on the 1st". A
   * naive implementation makes that expression fire almost never, and the bug
   * is invisible until someone checks the calendar.
   */
  bothDayFieldsRestricted: boolean;
}

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Names people actually write, rather than five fields of numbers. */
const ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

export function parseCron(expression: string): CronExpression {
  const normalised = ALIASES[expression.trim().toLowerCase()] ?? expression.trim();
  const fields = normalised.split(/\s+/);

  if (fields.length !== 5) {
    throw new CronParseError(
      `A cron expression has five fields — minute, hour, day of month, month, day of week — and this has ${fields.length}.`,
    );
  }

  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];

  return {
    minutes: parseField(minute, 0, 59, 'minute'),
    hours: parseField(hour, 0, 23, 'hour'),
    daysOfMonth: parseField(dayOfMonth, 1, 31, 'day of month'),
    months: parseField(month, 1, 12, 'month', MONTH_NAMES, 1),
    // 7 is Sunday as well as 0, which is what most people write and every
    // implementation accepts.
    daysOfWeek: parseField(dayOfWeek, 0, 7, 'day of week', DAY_NAMES, 0).map((day) =>
      day === 7 ? 0 : day,
    ),
    bothDayFieldsRestricted: dayOfMonth !== '*' && dayOfWeek !== '*',
  };
}

function parseField(
  field: string,
  min: number,
  max: number,
  label: string,
  names: string[] = [],
  nameOffset = 0,
): number[] {
  const values = new Set<number>();

  for (const part of field.split(',')) {
    const [range, stepText] = part.split('/');
    if (range === undefined || range === '') {
      throw new CronParseError(`"${field}" is not a valid ${label}.`);
    }

    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) {
      throw new CronParseError(`"${part}" has an invalid step in the ${label} field.`);
    }

    let start: number;
    let end: number;

    if (range === '*') {
      start = min;
      end = max;
    } else if (range.includes('-')) {
      const [from, to] = range.split('-');
      start = toNumber(from, label, names, nameOffset);
      end = toNumber(to, label, names, nameOffset);
    } else {
      start = toNumber(range, label, names, nameOffset);
      // A bare value with a step means "from here to the end", which is how
      // `5/15` reads and what every implementation does.
      end = stepText === undefined ? start : max;
    }

    if (start < min || end > max || start > end) {
      throw new CronParseError(`"${part}" is outside the ${label} range ${min}–${max}.`);
    }

    for (let value = start; value <= end; value += step) values.add(value);
  }

  if (values.size === 0) throw new CronParseError(`"${field}" matches no ${label}.`);
  return [...values].sort((a, b) => a - b);
}

function toNumber(
  text: string | undefined,
  label: string,
  names: string[],
  nameOffset: number,
): number {
  if (text === undefined || text === '') throw new CronParseError(`Missing a ${label} value.`);

  const named = names.indexOf(text.toLowerCase());
  if (named >= 0) return named + nameOffset;

  const value = Number(text);
  if (!Number.isInteger(value)) throw new CronParseError(`"${text}" is not a valid ${label}.`);
  return value;
}

/**
 * Whether a date in the target zone matches the day fields.
 *
 * `month` is 1-based and `weekday` is 0 = Sunday, matching what `zonedPartsAt`
 * returns and what `Date#getDay` means.
 */
export function matchesDay(
  cron: CronExpression,
  parts: { month: number; day: number; weekday: number },
): boolean {
  if (!cron.months.includes(parts.month)) return false;

  const dayOfMonth = cron.daysOfMonth.includes(parts.day);
  const dayOfWeek = cron.daysOfWeek.includes(parts.weekday);

  // See `bothDayFieldsRestricted`: either, not both.
  return cron.bothDayFieldsRestricted ? dayOfMonth || dayOfWeek : dayOfMonth && dayOfWeek;
}

/** A sentence describing the expression, for the workflow card. */
export function describeCron(expression: string): string {
  try {
    const cron = parseCron(expression);
    if (cron.minutes.length === 60) return `Every minute (${expression})`;
    if (cron.hours.length === 24 && cron.minutes.length === 1) {
      return `Hourly at :${String(cron.minutes[0]).padStart(2, '0')} (${expression})`;
    }
    return `Cron: ${expression}`;
  } catch {
    // Never throws: this renders a card, and a malformed expression is already
    // reported where it was entered.
    return `Cron: ${expression}`;
  }
}
