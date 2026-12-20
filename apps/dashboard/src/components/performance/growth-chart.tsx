'use client';

import { useMemo, useState } from 'react';
import clsx from 'clsx';
import {
  GROWTH_METRICS,
  PLATFORMS,
  growthLines,
  niceTicks,
  type GrowthMetric,
  type PlatformTotals,
  type SocialPlatform,
} from '@homelab/shared';
import { BRAND_VAR, compact } from './platform';

/**
 * Growth over the period: one line per platform in its brand colour, for the
 * metric chosen — views, likes, comments gained per day (or run up over the
 * period), or followers as a level.
 *
 * Hand-drawn SVG like the machine-load chart. The lines end in a dot with a
 * ring of surface so they read apart where they cross, and each is labelled
 * at its end as well as in the legend, so identity is never colour alone.
 * Hover shows every platform's value for that day.
 */

const METRIC_LABEL: Record<GrowthMetric, string> = {
  views: 'Views',
  likes: 'Likes',
  comments: 'Comments',
  followers: 'Followers',
};

const W = 900;
const H = 240;
const PAD = { top: 14, right: 118, bottom: 24, left: 44 };

export function GrowthChart({
  platforms,
  visible,
  compactHeader = false,
}: {
  platforms: PlatformTotals[];
  visible: Set<SocialPlatform>;
  /** On the overview: one row of controls, no cumulative toggle. */
  compactHeader?: boolean;
}) {
  const [metric, setMetric] = useState<GrowthMetric>('views');
  const [cumulative, setCumulative] = useState(false);
  const [hover, setHover] = useState<number | null>(null);

  const days = platforms[0]?.daily.map((day) => day.date) ?? [];
  const lines = useMemo(() => growthLines(platforms, visible, metric, cumulative), [platforms, visible, metric, cumulative]);
  const max = Math.max(1, ...lines.flatMap((line) => line.values.filter((value): value is number => value !== null)));
  const min = metric === 'followers' ? Math.min(...lines.flatMap((line) => line.values.filter((value): value is number => value !== null)), max) : 0;
  // Followers are a level: the axis starts near the lowest value so a gain of
  // ten on ten thousand is still visible.
  const floor = metric === 'followers' && Number.isFinite(min) ? Math.max(0, min - (max - min) * 0.2 - 1) : 0;
  const span = Math.max(1, max - floor);

  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const x = (index: number) => PAD.left + (days.length > 1 ? (index / (days.length - 1)) * innerW : innerW / 2);
  const y = (value: number) => PAD.top + innerH - ((value - floor) / span) * innerH;
  const ticks = metric === 'followers' ? [floor + span * 0.5, max] : niceTicks(max);
  const labelEvery = days.length <= 7 ? 1 : days.length <= 31 ? 6 : days.length <= 90 ? 15 : 60;

  const recordingSince = metric === 'followers' ? lines.filter((line) => line.firstIndex > 0 && line.firstIndex < line.values.length) : [];
  const noData = lines.every((line) => line.last === null);

  // End labels, pushed apart so two lines that finish close together stay legible.
  const endLabels = lines
    .filter((line) => line.last !== null)
    .map((line) => ({ platform: line.platform, y: y(line.last!), value: line.last! }))
    .sort((a, b) => a.y - b.y);
  for (let index = 1; index < endLabels.length; index += 1) {
    const prev = endLabels[index - 1]!;
    const current = endLabels[index]!;
    if (current.y - prev.y < 14) current.y = prev.y + 14;
  }

  return (
    <div>
      <div className={clsx('flex flex-wrap items-center gap-2 px-4 py-2', compactHeader ? '' : 'border-b border-line')}>
        <div className="flex rounded-2xl border border-line-bright/50 bg-panel p-0.5">
          {GROWTH_METRICS.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setMetric(option)}
              aria-pressed={metric === option}
              className={clsx(
                'rounded-full px-2.5 py-1 text-[11px] transition-colors',
                metric === option ? 'bg-panel-raised text-text' : 'text-text-dim hover:text-text',
              )}
            >
              {METRIC_LABEL[option]}
            </button>
          ))}
        </div>
        {metric !== 'followers' && !compactHeader ? (
          <label className="flex items-center gap-1.5 text-[11px] text-text-dim">
            <input type="checkbox" checked={cumulative} onChange={(event) => setCumulative(event.target.checked)} className="accent-signal" />
            running total
          </label>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-3 text-[11px] text-text-dim">
          {lines.map((line) => (
            <span key={line.platform} className="flex items-center gap-1.5">
              <span className="h-0.5 w-3 rounded-full" style={{ background: BRAND_VAR[line.platform] }} />
              {PLATFORMS[line.platform].label}
            </span>
          ))}
        </div>
      </div>

      {days.length === 0 || noData ? (
        <p className="px-4 py-12 text-center text-xs text-text-faint">
          {metric === 'followers'
            ? 'Followers are recorded each time a stats job runs — the line starts after the first one.'
            : 'No readings in this period yet.'}
        </p>
      ) : (
        <div className="relative px-2 pt-2">
          <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={`${METRIC_LABEL[metric]} over time by platform`} onMouseLeave={() => setHover(null)}>
            {ticks.map((tick) => (
              <g key={tick}>
                <line x1={PAD.left} x2={W - PAD.right} y1={y(tick)} y2={y(tick)} stroke="var(--color-line)" />
                <text x={PAD.left - 6} y={y(tick) + 3} textAnchor="end" className="fill-text-faint text-[10px]">
                  {compact(tick)}
                </text>
              </g>
            ))}
            <line x1={PAD.left} x2={W - PAD.right} y1={y(floor)} y2={y(floor)} stroke="var(--color-line-bright)" />
            {days.map((date, index) =>
              index % labelEvery === 0 || index === days.length - 1 ? (
                <text key={date} x={x(index)} y={H - 6} textAnchor={index === days.length - 1 ? 'end' : index === 0 ? 'start' : 'middle'} className="fill-text-faint text-[10px]">
                  {shortDate(date, days.length)}
                </text>
              ) : null,
            )}

            {hover !== null ? <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + innerH} stroke="var(--color-line-bright)" strokeDasharray="2 3" /> : null}

            {lines.map((line) => {
              const path = line.values
                .map((value, index) => (value === null ? null : `${x(index).toFixed(1)},${y(value).toFixed(1)}`))
                .reduce<string[]>((parts, point, index, all) => {
                  if (point === null) return parts;
                  const previous = index > 0 ? all[index - 1] : null;
                  parts.push(`${previous === null || previous === undefined ? 'M' : 'L'}${point}`);
                  return parts;
                }, [])
                .join(' ');
              return (
                <g key={line.platform}>
                  <path d={path} fill="none" stroke={BRAND_VAR[line.platform]} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" opacity={hover === null ? 0.95 : 0.7} />
                  {hover !== null && line.values[hover] !== null && line.values[hover] !== undefined ? (
                    <circle cx={x(hover)} cy={y(line.values[hover]!)} r="4" fill={BRAND_VAR[line.platform]} stroke="var(--color-panel)" strokeWidth="2" />
                  ) : null}
                </g>
              );
            })}
            {endLabels.map((label) => {
              const line = lines.find((entry) => entry.platform === label.platform)!;
              const lastIndex = line.values.length - 1 - [...line.values].reverse().findIndex((value) => value !== null);
              return (
                <g key={label.platform}>
                  <circle cx={x(lastIndex)} cy={y(label.value)} r="4" fill={BRAND_VAR[label.platform]} stroke="var(--color-panel)" strokeWidth="2" />
                  <text x={W - PAD.right + 10} y={label.y + 3} className="fill-text-dim text-[10px]">
                    {PLATFORMS[label.platform].label} {compact(label.value)}
                  </text>
                </g>
              );
            })}

            {days.map((date, index) => (
              <rect
                key={`hit-${date}`}
                x={x(index) - innerW / Math.max(1, days.length) / 2}
                y={PAD.top}
                width={innerW / Math.max(1, days.length)}
                height={innerH}
                fill="transparent"
                onMouseEnter={() => setHover(index)}
              />
            ))}
          </svg>

          {hover !== null && days[hover] ? (
            <div
              className="pointer-events-none absolute top-3 rounded-2xl border border-line-bright/50 bg-panel-raised px-2.5 py-2 text-[11px] shadow-lg"
              style={{ left: `${Math.min(80, Math.max(2, (x(hover) / W) * 100 + 1))}%` }}
            >
              <div className="text-text">{longDate(days[hover])}</div>
              <div className="mt-1 space-y-0.5">
                {lines.map((line) => (
                  <div key={line.platform} className="flex items-center justify-between gap-4 text-text-dim">
                    <span className="flex items-center gap-1.5">
                      <span className="size-2 rounded-sm" style={{ background: BRAND_VAR[line.platform] }} />
                      {PLATFORMS[line.platform].label}
                    </span>
                    <span className="tabular text-text">{line.values[hover] === null ? '—' : compact(line.values[hover])}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {recordingSince.length > 0 ? (
            <p className="px-2 pb-2 text-[11px] text-text-faint">
              Followers recorded since{' '}
              {recordingSince.map((line) => `${PLATFORMS[line.platform].label} ${longDate(days[line.firstIndex]!)}`).join(', ')}.
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}

function shortDate(iso: string, span: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  return span <= 7
    ? date.toLocaleDateString('en', { weekday: 'short', timeZone: 'UTC' })
    : date.toLocaleDateString('en', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

function longDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
