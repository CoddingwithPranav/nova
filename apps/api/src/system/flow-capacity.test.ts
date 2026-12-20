import { describe, expect, it } from 'vitest';
import { creditTotal, estimatedPerHour, latestCredits } from './flow-capacity.service.js';

describe('estimatedPerHour', () => {
  it('is every usable account rendering back to back - no batches, rests or pauses', () => {
    expect(estimatedPerHour({ render: 180, usable: 3 })).toBe(60);
    expect(estimatedPerHour({ render: 90, usable: 1 })).toBe(40);
  });

  it('is zero with no usable account', () => {
    expect(estimatedPerHour({ render: 180, usable: 0 })).toBe(0);
  });
});


describe('latestCredits', () => {
  const manual = (readAt: string, balance: number | null) => ({ readAt, byAccount: new Map([['a', balance]]) });

  it("takes the gateway's record when there is no manual read", () => {
    expect(latestCredits({ account: 'a', credits: 80, credits_at: '2026-10-04T01:00:00Z' }, undefined)).toEqual({
      credits: 80,
      creditsAt: '2026-10-04T01:00:00Z',
    });
  });

  it('takes the newer of the two', () => {
    const record = { account: 'a', credits: 60, credits_at: '2026-10-04T02:00:00Z' };
    expect(latestCredits(record, manual('2026-10-04T01:00:00.000Z', 100)).credits).toBe(60);
    expect(latestCredits(record, manual('2026-10-04T03:00:00.000Z', 40)).credits).toBe(40);
  });

  it('is null when neither has read the account', () => {
    expect(latestCredits({ account: 'a' }, manual('2026-10-04T01:00:00.000Z', null))).toEqual({ credits: null, creditsAt: null });
  });
});

describe('creditTotal', () => {
  it('sums what is known and is complete only when every usable account has a balance', () => {
    const total = creditTotal(
      [
        { usable: true, credits: 100, creditsAt: '2026-10-04T01:00:00Z' },
        { usable: false, credits: null },
        { usable: true, credits: 40, creditsAt: '2026-10-04T02:00:00Z' },
      ],
      undefined,
    );
    expect(total).toEqual({ total: 140, complete: true, readAt: '2026-10-04T02:00:00Z' });
    expect(creditTotal([{ usable: true, credits: 100 }, { usable: true, credits: null }], undefined)?.complete).toBe(false);
  });

  it('is null until anything has been read', () => {
    expect(creditTotal([{ usable: true, credits: null }], undefined)).toBeNull();
  });
});
