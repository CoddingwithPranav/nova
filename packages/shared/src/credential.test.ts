import { describe, expect, it } from 'vitest';
import { laneSlotsFor, missingOAuthScopes } from './credential.js';

describe('laneSlotsFor', () => {
  const row = (poolSlots: number, poolLanes: unknown = null) => ({ type: 'api-wrapper', poolSlots, poolLanes });

  it('reads the explicit lane entry first', () => {
    expect(laneSlotsFor(row(1, { flow: 3 }), 'flow')).toBe(3);
    expect(laneSlotsFor(row(1, { flow: 0 }), 'flow')).toBe(0);
  });

  it("falls back to the type's declared default for a lane the row does not name", () => {
    expect(laneSlotsFor(row(1, { flow: 1 }), 'gemini')).toBe(2);
    expect(laneSlotsFor(row(1), 'health')).toBe(4);
  });

  it('keeps a benched credential (poolSlots 0) out of every lane, defaults or not', () => {
    expect(laneSlotsFor(row(0), 'flow')).toBe(0);
    expect(laneSlotsFor(row(0), 'health')).toBe(0);
    expect(laneSlotsFor(row(0), null)).toBe(0);
    // Unless a lane is opened by hand.
    expect(laneSlotsFor(row(0, { flow: 1 }), 'flow')).toBe(1);
  });

  it('uses poolSlots for an unlaned pool and an unknown lane', () => {
    expect(laneSlotsFor({ type: 'kaggle', poolSlots: 2, poolLanes: null }, null)).toBe(2);
    expect(laneSlotsFor(row(1), 'nonsense')).toBe(1);
  });
});

describe('missingOAuthScopes', () => {
  const MONETARY = 'https://www.googleapis.com/auth/yt-analytics-monetary.readonly';
  const connected = (scope: string) => ({
    type: 'google-youtube',
    metadata: { connectedAt: '2026-09-01T00:00:00Z', scope },
  });

  it('names the revenue scope a channel connected before earnings is short of', () => {
    const before =
      'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/yt-analytics.readonly';
    expect(missingOAuthScopes(connected(before))).toEqual([MONETARY]);
  });

  it('is empty once every scope the type asks for was granted', () => {
    const all = [
      'https://www.googleapis.com/auth/youtube.upload',
      'https://www.googleapis.com/auth/youtube',
      'https://www.googleapis.com/auth/yt-analytics.readonly',
      MONETARY,
    ].join(' ');
    expect(missingOAuthScopes(connected(all))).toEqual([]);
  });

  it('says nothing about a row that has not connected — its scopes are not known yet', () => {
    expect(missingOAuthScopes({ type: 'google-youtube', metadata: {} })).toEqual([]);
    expect(missingOAuthScopes({ type: 'google-youtube', metadata: { scope: 'x' } })).toEqual([]);
  });

  it('reads a comma-separated grant too, which is how Meta and TikTok spell theirs', () => {
    const missing = missingOAuthScopes({
      type: 'tiktok',
      metadata: { connectedAt: '2026-09-01T00:00:00Z', scope: 'user.info.basic' },
    });
    expect(missing.length).toBeGreaterThan(0);
    expect(missing).not.toContain('user.info.basic');
  });

  it('is empty for a type with no OAuth at all', () => {
    expect(missingOAuthScopes({ type: 'groq', metadata: { connectedAt: 'x', scope: 'anything' } })).toEqual([]);
  });
});
