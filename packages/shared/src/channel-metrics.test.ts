import { describe, expect, it } from 'vitest';
import { channelMetrics } from './social.js';

describe('channelMetrics', () => {
  it("labels a YouTube Studio headline and leaves out what the read did not carry", () => {
    const metrics = channelMetrics('YOUTUBE', { headline: { views: 1200, watch_seconds: 7200, ctr: 4.1, earnings_usd: null } });
    expect(metrics).toEqual([
      { key: 'views', label: 'Views', value: 1200, format: 'number' },
      { key: 'watch_seconds', label: 'Watch time', value: 7200, format: 'hours' },
      { key: 'ctr', label: 'Click-through rate', value: 4.1, format: 'percent' },
    ]);
  });

  it("labels Business Suite's Results totals", () => {
    const metrics = channelMetrics('FACEBOOK', { totals: { followers: 5, views: 2700, viewers: 2200 } });
    expect(metrics.map((metric) => metric.label)).toEqual(['Followers', 'Views', 'Viewers']);
  });

  it('answers nothing for a missing read', () => {
    expect(channelMetrics('YOUTUBE', null)).toEqual([]);
    expect(channelMetrics('FACEBOOK', { totals: {} })).toEqual([]);
  });
});
