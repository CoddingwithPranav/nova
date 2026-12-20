import { describe, expect, it } from 'vitest';
import {
  backoffMs,
  isTransientStatus,
  parseRateLimitReset,
  parseRetryAfter,
  rateLimitWait,
} from './rate-limit.js';

const NOW = Date.parse('2026-08-28T12:00:00.000Z');

describe('parseRetryAfter', () => {
  it('reads delta-seconds, which is what most providers send', () => {
    expect(parseRetryAfter('120', NOW)).toBe(120_000);
    expect(parseRetryAfter(' 7 ', NOW)).toBe(7_000);
  });

  it('reads fractional seconds', () => {
    expect(parseRetryAfter('1.5', NOW)).toBe(1_500);
  });

  it('reads the HTTP-date form RFC 9110 also allows', () => {
    expect(parseRetryAfter('Fri, 28 Aug 2026 12:00:30 GMT', NOW)).toBe(30_000);
  });

  it('floors a date already in the past at zero rather than going negative', () => {
    expect(parseRetryAfter('Fri, 28 Aug 2026 11:59:00 GMT', NOW)).toBe(0);
    expect(parseRetryAfter('-5', NOW)).toBe(0);
  });

  it('answers null for anything it cannot read', () => {
    expect(parseRetryAfter(undefined, NOW)).toBeNull();
    expect(parseRetryAfter('', NOW)).toBeNull();
    expect(parseRetryAfter('soon', NOW)).toBeNull();
  });
});

describe('parseRateLimitReset', () => {
  it("reads Groq's duration strings", () => {
    expect(parseRateLimitReset('7.66s', NOW)).toBe(7_660);
    expect(parseRateLimitReset('2m59.56s', NOW)).toBe(179_560);
    expect(parseRateLimitReset('1h2m3s', NOW)).toBe(3_723_000);
  });

  it('reads milliseconds without mistaking them for minutes', () => {
    // The ordering trap: matching `m` before `ms` reads "500ms" as 500 minutes.
    expect(parseRateLimitReset('500ms', NOW)).toBe(500);
  });

  it("reads GitHub's epoch seconds", () => {
    expect(parseRateLimitReset(String(NOW / 1000 + 60), NOW)).toBe(60_000);
  });

  it('reads an x-ratelimit-reset given as epoch milliseconds', () => {
    expect(parseRateLimitReset(String(NOW + 45_000), NOW)).toBe(45_000);
  });

  it('reads a small number as a plain delta in seconds', () => {
    // 59 is far too small to be a date, so it cannot be anything else.
    expect(parseRateLimitReset('59', NOW)).toBe(59_000);
  });

  it('answers null for anything it cannot read', () => {
    expect(parseRateLimitReset('later', NOW)).toBeNull();
    expect(parseRateLimitReset('-1', NOW)).toBeNull();
    expect(parseRateLimitReset(null, NOW)).toBeNull();
  });
});

describe('backoffMs', () => {
  const random = () => 1; // full jitter drawn at its maximum, so the ceiling shows

  it('doubles per attempt', () => {
    expect(backoffMs({ attempt: 1, baseMs: 1000, random })).toBe(1000);
    expect(backoffMs({ attempt: 2, baseMs: 1000, random })).toBe(2000);
    expect(backoffMs({ attempt: 3, baseMs: 1000, random })).toBe(4000);
  });

  it('never exceeds the cap, however many attempts have passed', () => {
    expect(backoffMs({ attempt: 40, baseMs: 1000, maxMs: 60_000, random })).toBe(60_000);
  });

  it('jitters across the whole window, not around its edge', () => {
    // Full jitter is what breaks a convoy of nodes retrying in lockstep.
    expect(backoffMs({ attempt: 3, baseMs: 1000, random: () => 0 })).toBe(0);
    expect(backoffMs({ attempt: 3, baseMs: 1000, random: () => 0.5 })).toBe(2000);
  });
});

describe('rateLimitWait', () => {
  const random = () => 1;

  it("prefers the provider's own answer over a guess", () => {
    expect(
      rateLimitWait({ attempt: 1, headers: { 'retry-after': '30' }, now: NOW, random }),
    ).toEqual({ waitMs: 30_000, source: 'retry-after', capped: false });
  });

  it('falls back to the reset header when there is no Retry-After', () => {
    expect(
      rateLimitWait({ attempt: 1, headers: { 'x-ratelimit-reset': '10s' }, now: NOW, random }),
    ).toEqual({ waitMs: 10_000, source: 'ratelimit-reset', capped: false });
  });

  it('finds headers whatever their casing', () => {
    expect(
      rateLimitWait({ attempt: 1, headers: { 'Retry-After': '5' }, now: NOW, random }).waitMs,
    ).toBe(5_000);
  });

  it('accepts a Headers-like object as well as a plain record', () => {
    const headers = new Map([['retry-after', '12']]);
    expect(
      rateLimitWait({
        attempt: 1,
        headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
        now: NOW,
        random,
      }).waitMs,
    ).toBe(12_000);
  });

  it('caps a provider asking for longer than the budget allows, and says it capped', () => {
    // "Come back in four hours" must not become a job holding its place for
    // four hours; past the cap the caller gives up and the operator sees it.
    expect(
      rateLimitWait({
        attempt: 1,
        headers: { 'retry-after': '14400' },
        maxMs: 60_000,
        now: NOW,
        random,
      }),
    ).toEqual({ waitMs: 60_000, source: 'retry-after', capped: true });
  });

  it('backs off when the provider says nothing at all', () => {
    // Half the providers here send no rate-limit headers, so this is the
    // common path, not the exceptional one.
    expect(rateLimitWait({ attempt: 2, baseMs: 1000, now: NOW, random })).toEqual({
      waitMs: 2000,
      source: 'backoff',
      capped: false,
    });
    expect(rateLimitWait({ attempt: 2, baseMs: 1000, headers: {}, now: NOW, random }).source).toBe(
      'backoff',
    );
  });
});

describe('isTransientStatus', () => {
  it('fails over on a busy provider', () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      expect(isTransientStatus(status)).toBe(true);
    }
  });

  it('does not fail over on a request the next provider will also reject', () => {
    // A 400 or a 401 turns one clear error into several confusing ones, and
    // burns the fallback budget getting there.
    for (const status of [200, 400, 401, 403, 404, 422]) {
      expect(isTransientStatus(status)).toBe(false);
    }
  });
});
