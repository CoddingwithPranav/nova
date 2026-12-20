import { describe, expect, it } from 'vitest';
import { isRevenueReport, toMicros, windowDays } from './revenue-ingest.js';

describe('toMicros', () => {
  it('stores money as integer millionths', () => {
    expect(toMicros(421.5)).toBe(421_500_000n);
    expect(toMicros('0.01')).toBe(10_000n);
    expect(toMicros(0)).toBe(0n);
  });

  it('rounds rather than truncating, so a cent does not vanish', () => {
    expect(toMicros(0.0000005)).toBe(1n);
  });

  it('is null for anything that is not a number', () => {
    for (const value of [undefined, null, '', 'x', {}, NaN, Infinity]) {
      expect(toMicros(value)).toBeNull();
    }
  });
});

describe('windowDays', () => {
  it('counts both ends, because a report includes its last day', () => {
    expect(windowDays('2026-09-01', '2026-09-28')).toBe(28);
    expect(windowDays('2026-09-01', '2026-09-01')).toBe(1);
  });

  it('is null for a range it cannot read, or one that runs backwards', () => {
    expect(windowDays('2026-09-28', '2026-09-01')).toBeNull();
    expect(windowDays('not a date', '2026-09-01')).toBeNull();
    expect(windowDays(undefined, undefined)).toBeNull();
  });
});

describe('isRevenueReport', () => {
  it('matches only the Earnings operation of the analytics tool', () => {
    expect(isRevenueReport('youtube.analytics', { operation: 'revenue' })).toBe(true);
    expect(isRevenueReport('youtube.analytics', { operation: 'channelPerformance' })).toBe(false);
    expect(isRevenueReport('youtube.stats', { operation: 'revenue' })).toBe(false);
  });

  it('survives an input shape it does not recognise', () => {
    expect(isRevenueReport('youtube.analytics', null)).toBe(false);
    expect(isRevenueReport('youtube.analytics', 'nope')).toBe(false);
    expect(isRevenueReport('youtube.analytics', {})).toBe(false);
  });
});
