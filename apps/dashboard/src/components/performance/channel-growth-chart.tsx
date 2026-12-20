'use client';

import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { GROWTH_METRICS, channelGrowthLines, niceTicks, type ChannelPerformance, type GrowthMetric } from '@homelab/shared';
import { compact } from './platform';

/**
 * Growth over the period, one line per *channel* — every connected YouTube
 * channel and Facebook Page compared directly, not folded into their
 * platform's one aggregate line (`GrowthChart` does that one). Same hand-drawn
 * SVG language as `GrowthChart`, keyed by credentialId with a colour cycle
 * since several channels can share a platform (and so a brand colour).
 */

const METRIC_LABEL: Record<GrowthMetric, string> = {
  views: 'Views',
  likes: 'Likes',
  comments: 'Comments',
  followers: 'Followers',
};

const CHANNEL_COLORS = ['#4DC3FF', '#FF5C5C', '#5CDB6B', '#FFB84D', '#9D6DFF', '#F4E04D', '#FF6FB5', '#2DD4BF'];

const W = 900;
const H = 240;
const PAD = { top: 14, right: 24, bottom: 24, left: 44 };

export function ChannelGrowthChart({ channels }: { channels: ChannelPerformance[] }) {
  const [metric, setMetric] = useState<GrowthMetric>('views');
  const [cumulative, setCumulative] = useState(false);
  const [hover, setHover] = useState<number | null>(null);

  const colorOf = (credentialId: string) => CHANNEL_COLORS[channels.findIndex((channel) => channel.credentialId === credentialId) % CHANNEL_COLORS.length]!;
  const days = channels[0]?.daily.map((day) => day.date) ?? [];
  const lines = useMemo(() => channelGrowthLines(channels, metric, cumulative), [channels, metric, cumulative]);
  const max = Math.max(1, ...lines.flatMap((line) => line.values.filter((value): value is number => value !== null)));
  const min = metric === 'followers' ? Math.min(...lines.flatMap((line) => line.values.filter((value): value is number => value !== null)), max) : 0;
  const floor = metric === 'followers' && Number.isFinite(min) ? Math.max(0, min - (max - min) * 0.2 - 1) : 0;
  const span = Math.max(1, max - floor);

  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const x = (index: number) => PAD.left + (days.length > 1 ? (index / (days.length - 1)) * innerW : innerW / 2);
  const y = (value: number) => PAD.top + innerH - ((value - floor) / span) * innerH;
  const ticks = metric === 'followers' ? [floor + span * 0.5, max] : niceTicks(max);
  const labelEvery = days.length <= 7 ? 1 : days.length <= 31 ? 6 : days.length <= 90 ? 15 : 60;
  const noData = lines.every((line) => line.last === null);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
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
        {metric !== 'followers' ? (
          <label className="flex items-center gap-1.5 text-[11px] text-text-dim">
            <input type="checkbox" checked={cumulative} onChange={(event) => setCumulative(event.target.checked)} className="accent-signal" />
            running total
          </label>
        ) : null}
      </div>

      {days.length === 0 || noData ? (
        <p className="px-4 py-12 text-center text-xs text-text-faint">No readings in this period yet.</p>
      ) : (
        <div className="relative px-2 pt-2">
          <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={`${METRIC_LABEL[metric]} over time by channel`} onMouseLeave={() => setHover(null)}>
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
                <g key={line.credentialId}>
                  <path d={path} fill="none" stroke={colorOf(line.credentialId)} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" opacity={hover === null ? 0.95 : 0.7} />
                  {hover !== null && line.values[hover] !== null && line.values[hover] !== undefined ? (
                    <circle cx={x(hover)} cy={y(line.values[hover]!)} r="4" fill={colorOf(line.credentialId)} stroke="var(--color-panel)" strokeWidth="2" />
                  ) : null}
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
              style={{ left: `${Math.min(70, Math.max(2, (x(hover) / W) * 100 + 1))}%` }}
            >
              <div className="text-text">{longDate(days[hover])}</div>
              <div className="mt-1 space-y-0.5">
                {lines.map((line) => {
                  const channel = channels.find((entry) => entry.credentialId === line.credentialId);
                  return (
                    <div key={line.credentialId} className="flex items-center justify-between gap-4 text-text-dim">
                      <span className="flex items-center gap-1.5">
                        <span className="size-2 rounded-sm" style={{ background: colorOf(line.credentialId) }} />
                        {channel?.label ?? line.credentialId}
                      </span>
                      <span className="tabular text-text">{line.values[hover] === null ? '—' : compact(line.values[hover])}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-2.5 text-[11px] text-text-dim">
        {channels.map((channel) => (
          <span key={channel.credentialId} className="flex items-center gap-1.5">
            <span className="h-0.5 w-3 rounded-full" style={{ background: colorOf(channel.credentialId) }} />
            {channel.label}
          </span>
        ))}
      </div>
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
