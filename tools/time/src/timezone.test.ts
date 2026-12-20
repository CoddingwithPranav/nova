import { describe, expect, it } from 'vitest';
import {
  describeInstant,
  isDaylightSavingAt,
  isValidTimeZone,
  offsetMinutesAt,
  supportedTimeZones,
} from './timezone.js';

/** A summer instant and a winter instant, so DST is actually exercised. */
const SUMMER = new Date('2026-07-15T12:00:00Z');
const WINTER = new Date('2026-01-15T12:00:00Z');

describe('supportedTimeZones', () => {
  it('has the full IANA database, not a stub', () => {
    const zones = supportedTimeZones();
    expect(zones.length).toBeGreaterThan(100);
    expect(zones).toContain('Europe/Berlin');
  });

  /**
   * ICU reports one canonical id per zone, and which of a pair it picks varies
   * by build — this runtime lists Asia/Calcutta, not Asia/Kolkata. The list is
   * therefore a good picker but a bad validator, which is why isValidTimeZone
   * asks the Intl constructor instead.
   */
  it('may omit an alias that is nonetheless valid', () => {
    const zones = supportedTimeZones();
    const listed = zones.includes('Asia/Kolkata') || zones.includes('Asia/Calcutta');
    expect(listed).toBe(true);
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('Asia/Calcutta')).toBe(true);
  });
});

describe('isValidTimeZone', () => {
  it('accepts IANA names and legacy aliases', () => {
    expect(isValidTimeZone('Europe/Berlin')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('US/Eastern')).toBe(true);
  });

  it('rejects nonsense', () => {
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('GMT+5')).toBe(false);
  });
});

describe('offsetMinutesAt', () => {
  it('is zero for UTC', () => {
    expect(offsetMinutesAt(SUMMER, 'UTC')).toBe(0);
  });

  it('follows the DST transition rather than assuming one offset per zone', () => {
    expect(offsetMinutesAt(WINTER, 'Europe/Berlin')).toBe(60); // CET
    expect(offsetMinutesAt(SUMMER, 'Europe/Berlin')).toBe(120); // CEST
  });

  it('handles a half-hour zone', () => {
    expect(offsetMinutesAt(SUMMER, 'Asia/Kolkata')).toBe(330);
  });

  it('handles a three-quarter-hour zone', () => {
    expect(offsetMinutesAt(SUMMER, 'Asia/Kathmandu')).toBe(345);
  });

  it('handles negative offsets', () => {
    expect(offsetMinutesAt(WINTER, 'America/New_York')).toBe(-300); // EST
    expect(offsetMinutesAt(SUMMER, 'America/New_York')).toBe(-240); // EDT
  });
});

describe('isDaylightSavingAt', () => {
  it('is true in the northern summer for a northern zone', () => {
    expect(isDaylightSavingAt(SUMMER, 'Europe/Berlin')).toBe(true);
    expect(isDaylightSavingAt(WINTER, 'Europe/Berlin')).toBe(false);
  });

  it('is inverted for a southern-hemisphere zone', () => {
    expect(isDaylightSavingAt(SUMMER, 'Australia/Sydney')).toBe(false);
    expect(isDaylightSavingAt(WINTER, 'Australia/Sydney')).toBe(true);
  });

  it('is never true for a zone that does not observe DST', () => {
    expect(isDaylightSavingAt(SUMMER, 'Asia/Kolkata')).toBe(false);
    expect(isDaylightSavingAt(WINTER, 'Asia/Kolkata')).toBe(false);
    expect(isDaylightSavingAt(SUMMER, 'UTC')).toBe(false);
  });
});

describe('describeInstant', () => {
  it('renders the same instant differently per zone but keeps the timestamp identical', () => {
    const berlin = describeInstant(SUMMER, 'Europe/Berlin');
    const kolkata = describeInstant(SUMMER, 'Asia/Kolkata');

    expect(berlin.localTime).toBe('2026-07-15T14:00:00');
    expect(kolkata.localTime).toBe('2026-07-15T17:30:00');
    expect(berlin.timestamp).toBe(kolkata.timestamp);
    expect(berlin.epochMs).toBe(kolkata.epochMs);
  });

  it('formats the offset as ±HH:MM', () => {
    expect(describeInstant(SUMMER, 'Asia/Kolkata').utcOffset).toBe('+05:30');
    expect(describeInstant(WINTER, 'America/New_York').utcOffset).toBe('-05:00');
    expect(describeInstant(SUMMER, 'UTC').utcOffset).toBe('+00:00');
  });

  it('reports the DST-aware abbreviation', () => {
    expect(describeInstant(SUMMER, 'Europe/Berlin').abbreviation).toBe('GMT+2');
    expect(describeInstant(WINTER, 'Europe/Berlin').abbreviation).toBe('GMT+1');
  });

  it('crosses the date line correctly', () => {
    const lateUtc = new Date('2026-07-15T23:30:00Z');
    expect(describeInstant(lateUtc, 'Asia/Tokyo').date).toBe('2026-07-16');
    expect(describeInstant(lateUtc, 'America/Los_Angeles').date).toBe('2026-07-15');
  });

  it('renders midnight as 00, not 24', () => {
    const midnightUtc = new Date('2026-07-15T00:00:00Z');
    expect(describeInstant(midnightUtc, 'UTC').time).toBe('00:00:00');
  });

  it('names the weekday in the target zone', () => {
    const lateUtc = new Date('2026-07-15T23:30:00Z'); // Wednesday in UTC
    expect(describeInstant(lateUtc, 'UTC').dayOfWeek).toBe('Wednesday');
    expect(describeInstant(lateUtc, 'Asia/Tokyo').dayOfWeek).toBe('Thursday');
  });

  it('rejects an unknown zone rather than silently using server local time', () => {
    expect(() => describeInstant(SUMMER, 'Mars/Olympus')).toThrow(/not an IANA timezone/);
  });

  it('straddles a DST boundary correctly on both sides', () => {
    // Europe/Berlin springs forward at 01:00 UTC on 2026-03-29.
    const before = describeInstant(new Date('2026-03-29T00:59:00Z'), 'Europe/Berlin');
    const after = describeInstant(new Date('2026-03-29T01:01:00Z'), 'Europe/Berlin');

    expect(before.utcOffset).toBe('+01:00');
    expect(before.time).toBe('01:59:00');
    expect(after.utcOffset).toBe('+02:00');
    expect(after.time).toBe('03:01:00');
  });
});
