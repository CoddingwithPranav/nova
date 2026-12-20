import { describe, expect, it } from 'vitest';
import { portfolioFrom } from './growth.service.js';

const AT = new Date('2026-10-09T00:00:00Z');

describe('portfolioFrom', () => {
  it('reads topics and proposals from a well-formed entry', () => {
    const result = portfolioFrom(
      {
        topics: [{ key: 'foodzoo', label: 'Demo Kitchen', status: 'losing', judged: 8, winners: 1, losers: 5 }],
        proposals: [{ key: 'foodzoo', label: 'Demo Kitchen', action: 'disable', reason: '5 of 8 judged posts were losers.', from: 'enabled', to: 'disabled' }],
      },
      AT,
    );
    expect(result).toEqual({
      at: AT.toISOString(),
      topics: [{ key: 'foodzoo', label: 'Demo Kitchen', status: 'losing', judged: 8, winners: 1, losers: 5 }],
      proposals: [{ key: 'foodzoo', label: 'Demo Kitchen', action: 'disable', reason: '5 of 8 judged posts were losers.', from: 'enabled', to: 'disabled' }],
    });
  });

  it('falls back to empty lists and safe defaults rather than crashing on a malformed entry', () => {
    expect(portfolioFrom(null, AT)).toEqual({ at: AT.toISOString(), topics: [], proposals: [] });
    expect(portfolioFrom({ topics: 'not an array', proposals: [{ action: 'nonsense' }] }, AT)).toEqual({
      at: AT.toISOString(),
      topics: [],
      proposals: [{ key: '', label: '', action: 'watch', reason: '', from: null, to: null }],
    });
  });
});
