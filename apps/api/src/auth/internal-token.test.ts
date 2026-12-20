import { describe, expect, it } from 'vitest';
import { internalTokenOf, matchesInternalToken } from './internal-token.js';

describe('internal service token', () => {
  const token = 'a'.repeat(64);

  it('accepts the configured token as a bearer', () => {
    expect(matchesInternalToken(`Bearer ${token}`, token)).toBe(true);
  });

  it('refuses a different token of the same length', () => {
    expect(matchesInternalToken(`Bearer ${'b'.repeat(64)}`, token)).toBe(false);
  });

  it('refuses a prefix or a longer value', () => {
    expect(matchesInternalToken(`Bearer ${token.slice(0, 10)}`, token)).toBe(false);
    expect(matchesInternalToken(`Bearer ${token}x`, token)).toBe(false);
  });

  it('refuses everything when no token is configured', () => {
    // An unset token must not turn an empty bearer into a pass.
    expect(matchesInternalToken('Bearer ', '')).toBe(false);
    expect(matchesInternalToken(undefined, '')).toBe(false);
    expect(matchesInternalToken(`Bearer ${token}`, undefined)).toBe(false);
  });

  it('refuses a header that is not a bearer', () => {
    expect(matchesInternalToken(token, token)).toBe(false);
    expect(matchesInternalToken(`Basic ${token}`, token)).toBe(false);
  });

  it('reads INTERNAL_API_TOKEN, falling back to HOMELAB_API_KEY', () => {
    expect(internalTokenOf({ INTERNAL_API_TOKEN: 'x', HOMELAB_API_KEY: 'y' })).toBe('x');
    expect(internalTokenOf({ HOMELAB_API_KEY: 'y' })).toBe('y');
    expect(internalTokenOf({ INTERNAL_API_TOKEN: '  ' })).toBeUndefined();
    expect(internalTokenOf({})).toBeUndefined();
  });
});
