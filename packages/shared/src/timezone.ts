/**
 * Timezone arithmetic, from the runtime's own ICU data.
 *
 * No dependency: the IANA database ships with Node, and a library pinned in
 * this repo would be a second, staler copy of it. `Intl` is the interface to
 * that data, and everything here is a thin, tested wrapper over it.
 *
 * Lives in `shared` because both the worker (computing when a schedule next
 * fires) and the API (showing the operator that time) must agree to the
 * minute. Two implementations would disagree exactly twice a year.
 */

/**
 * Whether a zone name is usable.
 *
 * Uses the `Intl.DateTimeFormat` constructor, **never** membership of
 * `Intl.supportedValuesOf('timeZone')`. That list omits aliases: on this build
 * it contains `Asia/Calcutta` and not `Asia/Kolkata`, so validating by
 * membership would reject the spelling most people actually write.
 */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday, matching `Date#getDay`. */
  weekday: number;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * One formatter per zone. Building an `Intl.DateTimeFormat` costs far more
 * than using one, and a schedule's next occurrence asks for many instants —
 * a rule that skips weekdays walks candidates one by one.
 */
const partsFormatters = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = partsFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    partsFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/** The wall-clock time a zone shows at a given instant. */
export function zonedPartsAt(instant: Date, timeZone: string): ZonedParts {
  const formatter = partsFormatter(timeZone);

  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }

  return {
    year: Number(parts['year']),
    month: Number(parts['month']),
    day: Number(parts['day']),
    // `hour12: false` renders midnight as 24 in some ICU versions, which would
    // otherwise put a daily 00:00 schedule an hour into the wrong day.
    hour: Number(parts['hour']) % 24,
    minute: Number(parts['minute']),
    second: Number(parts['second']),
    weekday: Math.max(0, WEEKDAYS.indexOf(parts['weekday'] ?? 'Sun')),
  };
}

/**
 * The zone's offset from UTC, in minutes, at a given instant.
 *
 * Measured by comparing the wall-clock time the zone reports against the same
 * instant in UTC — not looked up from a table that assumes one offset per
 * zone. That is what makes it correct on either side of a DST boundary.
 */
export function offsetMinutesAt(instant: Date, timeZone: string): number {
  const parts = zonedPartsAt(instant, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  // Rounded to the minute: some historical zones used second-level offsets,
  // but every current one is a whole number of minutes.
  return Math.round((asUtc - instant.getTime()) / 60_000);
}

/**
 * The instant at which a zone shows the given wall-clock time.
 *
 * The inverse of `zonedPartsAt`, and the harder direction — a wall-clock time
 * does not determine an instant on its own, because the offset that converts
 * it depends on the instant you are trying to find.
 *
 * Resolved by measuring rather than solving: guess with one offset, measure the
 * offset that actually applies at the guess, and correct. One correction is
 * enough for every real zone, because offsets change by at most a couple of
 * hours and never twice within the same day.
 *
 * **Ambiguous and skipped times.** When the clocks go forward, 02:30 does not
 * exist; the correction lands on 03:30, which is the first real moment at or
 * after the requested one. When they go back, 01:30 happens twice; this
 * returns the first. Both are stated in docs/scheduling.md rather than left to
 * be discovered.
 */
export function instantFromZoned(
  parts: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string,
): Date {
  const asIfUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);

  const firstGuess = new Date(asIfUtc - offsetMinutesAt(new Date(asIfUtc), timeZone) * 60_000);
  const measured = offsetMinutesAt(firstGuess, timeZone);
  return new Date(asIfUtc - measured * 60_000);
}
