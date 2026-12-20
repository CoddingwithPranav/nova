import { describe, expect, it } from 'vitest';
import { capResetsAt, DEFAULT_PUBLISH_PACING, nextGapSlot, nextLabSlot, nextPublishSlot, postsInWindow, pacingFor, pacingFrom, pacingPolicyFrom, type PublishPacing } from './publish-pacing.js';

const NOW = new Date('2026-09-14T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const minutesFromNow = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

const PACING: PublishPacing = pacingFrom({ minGapMinutes: 30, maxPerDay: 2 });

describe('nextPublishSlot', () => {
  it('lets an account with no recent posts post now', () => {
    expect(nextPublishSlot([], NOW, PACING)).toBeNull();
    expect(nextPublishSlot([minutesAgo(25 * 60)], NOW, PACING)).toBeNull();
  });

  it('holds a second post until thirty minutes after the first', () => {
    expect(nextPublishSlot([minutesAgo(10)], NOW, PACING)).toEqual(minutesFromNow(20));
  });

  it('lets it go once the gap has passed and the cap has room', () => {
    expect(nextPublishSlot([minutesAgo(31)], NOW, PACING)).toBeNull();
  });

  it('holds a third post in a day until the oldest ages out', () => {
    const slot = nextPublishSlot([minutesAgo(600), minutesAgo(60)], NOW, PACING);
    expect(slot).toEqual(minutesFromNow(24 * 60 - 600));
  });

  it('takes the later of the two limits', () => {
    // Cap full, and the newest post only five minutes old: the cap is later.
    const slot = nextPublishSlot([minutesAgo(24 * 60 - 1), minutesAgo(5)], NOW, PACING);
    expect(slot).toEqual(minutesFromNow(25));
  });

  it('counts a burst past the cap from the right post', () => {
    // Three already in the window (posted before pacing existed): room comes
    // when the second-newest ages out, not the oldest.
    const slot = nextPublishSlot([minutesAgo(900), minutesAgo(600), minutesAgo(60)], NOW, PACING);
    expect(slot).toEqual(minutesFromNow(24 * 60 - 600));
  });

  it('turns each rule off at zero', () => {
    expect(nextPublishSlot([minutesAgo(1)], NOW, { ...PACING, minGapMs: 0 })).toBeNull();
    expect(nextPublishSlot([minutesAgo(600), minutesAgo(60)], NOW, { ...PACING, maxPerWindow: 0 })).toBeNull();
  });
});

describe('pacingFrom', () => {
  it('defaults to 10 minutes apart, 2 a day', () => {
    expect(DEFAULT_PUBLISH_PACING).toEqual({ minGapMs: 10 * 60_000, maxPerWindow: 2, windowMs: 24 * 60 * 60_000 });
  });

  it('reads Settings, where zero disables', () => {
    expect(pacingFrom({ minGapMinutes: 0, maxPerDay: 5 })).toEqual({ minGapMs: 0, maxPerWindow: 5, windowMs: 24 * 60 * 60_000 });
  });
});

describe('pacingPolicyFrom', () => {
  it('gives an overridden account its own limits and every other account the defaults', () => {
    const policy = pacingPolicyFrom({ minGapMinutes: 10, maxPerDay: 2, labGapMinutes: 10, accounts: { yt: { maxPerDay: 3 }, ig: { minGapMinutes: 120 } } });
    expect(pacingFor(policy, 'yt')).toEqual({ minGapMs: 600_000, maxPerWindow: 3, windowMs: 86_400_000 });
    expect(pacingFor(policy, 'ig')).toEqual({ minGapMs: 7_200_000, maxPerWindow: 2, windowMs: 86_400_000 });
    expect(pacingFor(policy, 'tt')).toEqual({ minGapMs: 600_000, maxPerWindow: 2, windowMs: 86_400_000 });
  });
});

describe('nextLabSlot', () => {
  const policy = pacingPolicyFrom({ minGapMinutes: 10, maxPerDay: 2, labGapMinutes: 10, accounts: {} });
  it('holds any post until ten minutes after the newest post anywhere', () => {
    expect(nextLabSlot(minutesAgo(4), NOW, policy)).toEqual(minutesFromNow(6));
    expect(nextLabSlot(minutesAgo(12), NOW, policy)).toBeNull();
    expect(nextLabSlot(null, NOW, policy)).toBeNull();
    expect(nextLabSlot(minutesAgo(1), NOW, { ...policy, labGapMs: 0 })).toBeNull();
  });
});

describe('capResetsAt and nextGapSlot', () => {
  it('tells a full day apart from a gap', () => {
    // Two in the day on a cap of two, the newer ten minutes ago.
    const history = [minutesAgo(600), minutesAgo(10)];
    expect(capResetsAt(history, NOW, PACING)).toEqual(minutesFromNow(24 * 60 - 600));
    expect(nextGapSlot(history, NOW, PACING)).toEqual(minutesFromNow(20));
    expect(postsInWindow(history, NOW, PACING)).toBe(2);
  });

  it('reports no cap under the limit, and no gap once it has passed', () => {
    expect(capResetsAt([minutesAgo(60)], NOW, PACING)).toBeNull();
    expect(nextGapSlot([minutesAgo(60)], NOW, PACING)).toBeNull();
  });

  it('keeps nextPublishSlot as the later of the two', () => {
    const history = [minutesAgo(600), minutesAgo(10)];
    expect(nextPublishSlot(history, NOW, PACING)).toEqual(capResetsAt(history, NOW, PACING));
  });

  it('carries the order, every platform listed once', () => {
    expect(pacingPolicyFrom({ minGapMinutes: 10, maxPerDay: 2, labGapMinutes: 10, accounts: {} }).order).toEqual([
      'YOUTUBE',
      'FACEBOOK',
      'INSTAGRAM',
      'TIKTOK',
    ]);
  });
});
