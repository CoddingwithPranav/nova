import { ToolPermanentError } from '@homelab/tool-sdk';
import { isValidTimeZone, offsetMinutesAt } from '@homelab/shared';

/**
 * Timezone arithmetic via the platform's own IANA database.
 *
 * The rule this tool exists to honour: the instant is the source of truth, and
 * a timezone is only a way of rendering it. Never read the server's local
 * clock, never add a fixed offset — DST transitions and political changes make
 * a stored offset wrong within months, whereas `Intl` is updated with the
 * runtime's ICU data (docs/create-your-first-tool.md).
 */

/** Every zone this Node build knows about. Node 24 ships full ICU. */
export function supportedTimeZones(): string[] {
  const supported = Intl.supportedValuesOf('timeZone');
  return [...supported].sort();
}

/**
 * Re-exported from `@homelab/shared`.
 *
 * The workflow scheduler needs exactly the same answer this tool does, and two
 * implementations of "what is this zone's offset right now" would disagree on
 * precisely the days it matters. One copy lives in shared; this keeps the name
 * available where the tool already used it.
 */
export { isValidTimeZone, offsetMinutesAt };

export function assertTimeZone(timeZone: string): void {
  if (!isValidTimeZone(timeZone)) {
    throw new ToolPermanentError(
      `"${timeZone}" is not an IANA timezone. Expected something like "Europe/Berlin" or "Asia/Kolkata".`,
    );
  }
}

export interface ZonedTime {
  timezone: string;
  /** Wall-clock time in that zone, ISO-like: 2026-08-26T14:05:09 */
  localTime: string;
  /** Calendar date in that zone. */
  date: string;
  /** Clock time in that zone. */
  time: string;
  /** UTC offset as ±HH:MM, correct for this instant including DST. */
  utcOffset: string;
  offsetMinutes: number;
  /** Short zone name for this instant, e.g. CEST — reflects DST. */
  abbreviation: string;
  /** True when the zone is observing daylight saving at this instant. */
  isDaylightSaving: boolean;
  dayOfWeek: string;
  /** The instant itself, which is what every consumer should compare on. */
  timestamp: string;
  epochMs: number;
}

/**
 * Renders one instant in one zone.
 *
 * Everything derived here comes from formatting the same `Date`, so the parts
 * cannot disagree with each other the way separately-computed fields would.
 */
export function describeInstant(instant: Date, timeZone: string): ZonedTime {
  assertTimeZone(timeZone);

  const parts = formatParts(instant, timeZone);
  const date = `${parts['year']}-${parts['month']}-${parts['day']}`;
  const time = `${parts['hour']}:${parts['minute']}:${parts['second']}`;
  const offsetMinutes = offsetMinutesAt(instant, timeZone);

  return {
    timezone: timeZone,
    localTime: `${date}T${time}`,
    date,
    time,
    utcOffset: formatOffset(offsetMinutes),
    offsetMinutes,
    abbreviation: zoneAbbreviation(instant, timeZone),
    isDaylightSaving: isDaylightSavingAt(instant, timeZone),
    dayOfWeek: new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long' }).format(instant),
    timestamp: instant.toISOString(),
    epochMs: instant.getTime(),
  };
}

function formatParts(instant: Date, timeZone: string): Record<string, string> {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(instant)) {
    // hour12:false still yields "24" for midnight in some ICU versions.
    parts[part.type] = part.type === 'hour' && part.value === '24' ? '00' : part.value;
  }
  return parts;
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const absolute = Math.abs(minutes);
  const hh = String(Math.floor(absolute / 60)).padStart(2, '0');
  const mm = String(absolute % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

function zoneAbbreviation(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'short',
  }).formatToParts(instant);
  return parts.find((part) => part.type === 'timeZoneName')?.value ?? '';
}

/**
 * Whether the zone is on summer time at this instant.
 *
 * Compared against January and July of the same year rather than a hard-coded
 * month, because the southern hemisphere's summer is the northern's winter and
 * a fixed "check June" test gets Australia backwards.
 */
export function isDaylightSavingAt(instant: Date, timeZone: string): boolean {
  const year = instant.getUTCFullYear();
  const january = offsetMinutesAt(new Date(Date.UTC(year, 0, 1)), timeZone);
  const july = offsetMinutesAt(new Date(Date.UTC(year, 6, 1)), timeZone);
  const standard = Math.min(january, july);
  return offsetMinutesAt(instant, timeZone) > standard;
}
