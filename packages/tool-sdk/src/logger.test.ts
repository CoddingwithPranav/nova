import { describe, expect, it } from 'vitest';
import { redact, REDACTED } from './logger.js';

describe('redact — by field name', () => {
  it('strips the obvious ones', () => {
    expect(redact({ password: 'hunter2', secret: 'x', token: 'y' })).toEqual({
      password: REDACTED,
      secret: REDACTED,
      token: REDACTED,
    });
  });

  it('matches as a substring, case-insensitively', () => {
    expect(
      redact({ openaiApiKey: 'x', DB_PASSWORD: 'y', Authorization: 'z', api_key: 'w' }),
    ).toEqual({
      openaiApiKey: REDACTED,
      DB_PASSWORD: REDACTED,
      Authorization: REDACTED,
      api_key: REDACTED,
    });
  });

  it('leaves ordinary fields alone', () => {
    const meta = { location: 'Berlin', temperature: 21.5, isDay: true };
    expect(redact(meta)).toEqual(meta);
  });

  it('reaches into nested objects and arrays', () => {
    expect(
      redact({ service: { auth: { token: 'x' }, url: 'https://example.com' }, keys: [{ secret: 'y' }] }),
    ).toEqual({
      service: { auth: REDACTED, url: 'https://example.com' },
      keys: [{ secret: REDACTED }],
    });
  });
});

describe('redact — by value shape', () => {
  it('catches a credential passed under an innocent field name', () => {
    expect(redact({ note: 'use sk-abcdefghijklmnopqrstuvwxyz012345' }).note).toBe(REDACTED);
    expect(redact({ v: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }).v).toBe(REDACTED);
    expect(redact({ v: 'xoxb-1234567890-abcdefghij' }).v).toBe(REDACTED);
    expect(redact({ v: 'AKIAIOSFODNN7EXAMPLE' }).v).toBe(REDACTED);
  });

  it('catches a JWT', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    expect(redact({ v: jwt }).v).toBe(REDACTED);
  });

  it('does not flag ordinary prose that merely contains "sk"', () => {
    expect(redact({ v: 'the sky is clear' }).v).toBe('the sky is clear');
  });
});

describe('redact — shape preservation', () => {
  it('passes scalars through untouched', () => {
    expect(redact(42)).toBe(42);
    expect(redact(null)).toBe(null);
    expect(redact(true)).toBe(true);
    expect(redact(undefined)).toBe(undefined);
  });

  it('stops at a depth limit rather than recursing forever', () => {
    let deep: Record<string, unknown> = { value: 'bottom' };
    for (let i = 0; i < 12; i += 1) deep = { nested: deep };

    // It returns *something* for every depth, which is what matters: a log
    // call must never throw or hang because a payload was deeply nested.
    expect(() => redact(deep)).not.toThrow();
    expect(JSON.stringify(redact(deep))).toContain(REDACTED);
  });
});
