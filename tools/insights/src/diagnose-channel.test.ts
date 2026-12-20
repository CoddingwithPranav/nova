import { describe, expect, it } from 'vitest';
import { diagnoseVerdict } from './diagnose-channel.js';

const verdict = (v: 'winner' | 'average' | 'loser') => ({ verdict: v });

describe('diagnoseVerdict', () => {
  it('does not diagnose with too little history', () => {
    const result = diagnoseVerdict({ recent: [verdict('loser'), verdict('loser')], lookback: 4, hasThumbnail: true });
    expect(result.underperforming).toBe(false);
  });

  it('does not diagnose with no thumbnail, even if every post lost', () => {
    const result = diagnoseVerdict({ recent: [verdict('loser'), verdict('loser'), verdict('loser'), verdict('loser')], lookback: 4, hasThumbnail: false });
    expect(result.underperforming).toBe(false);
  });

  it('diagnoses when most of the recent posts lost', () => {
    const result = diagnoseVerdict({ recent: [verdict('loser'), verdict('loser'), verdict('loser'), verdict('average')], lookback: 4, hasThumbnail: true });
    expect(result.underperforming).toBe(true);
  });

  it('does not diagnose a channel that is mostly doing fine', () => {
    const result = diagnoseVerdict({ recent: [verdict('winner'), verdict('average'), verdict('loser'), verdict('average')], lookback: 4, hasThumbnail: true });
    expect(result.underperforming).toBe(false);
  });
});
