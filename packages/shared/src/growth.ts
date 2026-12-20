import type { DailyPoint, GrowthMetric, PlatformTotals, SocialPlatform } from './social.js';

/**
 * Shapes the overview's per-day data into the lines the growth chart draws.
 *
 * Views, likes and comments are gains per day; `cumulative` runs them up over
 * the period so the line reads as "how far we have come". Followers is already
 * a level, never accumulated, and is null before recording began — the line
 * simply starts where the data does.
 */
export interface GrowthLine {
  platform: SocialPlatform;
  /** One point per day; null where nothing is known (followers before recording). */
  values: Array<number | null>;
  /** The first index with a value, for the "recording since" note. */
  firstIndex: number;
  last: number | null;
}

export function growthLines(
  platforms: readonly PlatformTotals[],
  visible: ReadonlySet<SocialPlatform>,
  metric: GrowthMetric,
  cumulative: boolean,
): GrowthLine[] {
  return platforms
    .filter((row) => visible.has(row.platform))
    .map((row) => {
      let running = 0;
      const values = row.daily.map((day) => {
        if (metric === 'followers') return day.followers;
        const gained = day[metric];
        if (!cumulative) return gained;
        running += gained;
        return running;
      });
      const firstIndex = values.findIndex((value) => value !== null);
      return {
        platform: row.platform,
        values,
        firstIndex: firstIndex === -1 ? values.length : firstIndex,
        last: [...values].reverse().find((value) => value !== null) ?? null,
      };
    });
}

/** One line per *channel*, not per platform — `growthLines`' sibling for the "every channel, compared" chart, since a platform can hold several connected channels that a platform-level line would flatten into one. */
export interface ChannelGrowthLine {
  credentialId: string;
  values: Array<number | null>;
  firstIndex: number;
  last: number | null;
}

export function channelGrowthLines(
  channels: readonly { credentialId: string; daily: readonly DailyPoint[] }[],
  metric: GrowthMetric,
  cumulative: boolean,
): ChannelGrowthLine[] {
  return channels.map((row) => {
    let running = 0;
    // `daily` is optional in practice, not just in type: a channel read from
    // an API that hasn't shipped it yet (this field is newer than the row
    // shape some deployments still answer with) must not crash the chart.
    const values = (row.daily ?? []).map((day) => {
      if (metric === 'followers') return day.followers;
      const gained = day[metric];
      if (!cumulative) return gained;
      running += gained;
      return running;
    });
    const firstIndex = values.findIndex((value) => value !== null);
    return {
      credentialId: row.credentialId,
      values,
      firstIndex: firstIndex === -1 ? values.length : firstIndex,
      last: [...values].reverse().find((value) => value !== null) ?? null,
    };
  });
}

/** Axis ticks: up to four, on round numbers, never more than the maximum. */
export function niceTicks(max: number): number[] {
  if (max <= 0) return [];
  const rough = max / 3;
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, rough)));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * magnitude).find((n) => n >= rough) ?? magnitude;
  const ticks: number[] = [];
  for (let tick = step; tick <= max; tick += step) ticks.push(tick);
  return ticks.slice(0, 4);
}
