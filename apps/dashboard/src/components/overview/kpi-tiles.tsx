'use client';

import Link from 'next/link';
import clsx from 'clsx';
import type { ProductionSummary } from '@homelab/shared';
import { Sparkline } from '@/components/charts/sparkline';

/**
 * The four numbers that say how the lab is doing, each with its fortnight
 * under it. Replaces the sentence strip: a trend is read faster than a clause.
 */
export function KpiTiles({ summary }: { summary: ProductionSummary | undefined }) {
  if (!summary) {
    return (
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="panel h-28 animate-pulse" />
        ))}
      </div>
    );
  }
  const { videos, runs, posts, jobs } = summary;
  const attention = jobs.failed24h > 0 || jobs.waiting > 0;
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Tile label="Videos" value={videos.last7d} unit="this week" series={videos.daily} tone="text-signal" href="/files" hint={`${videos.finals} finals · ${videos.total} all time`} />
      <Tile label="Runs" value={runs.last7d} unit="this week" series={runs.daily} tone={runs.failed7d > 0 ? 'text-state-queued' : 'text-state-completed'} href="/runs" hint={runs.failed7d > 0 ? `${runs.failed7d} failed · ${runs.running} live` : `${runs.running} live · ${runs.finishedToday} done today`} />
      <Tile label="Posts" value={posts.last7d} unit="this week" series={posts.daily} tone="text-state-running" href="/social" hint={`${posts.total} published all time`} />
      <Tile
        label="Jobs"
        value={jobs.running + jobs.queued}
        unit="in flight"
        tone={attention ? 'text-state-failed' : 'text-text-dim'}
        href={jobs.failed24h > 0 ? '/jobs?status=FAILED' : '/jobs'}
        hint={
          attention
            ? [jobs.failed24h > 0 ? `${jobs.failed24h} failed in 24 h` : null, jobs.waiting > 0 ? `${jobs.waiting} awaiting review` : null].filter(Boolean).join(' · ')
            : `${jobs.running} running · ${jobs.queued} queued`
        }
      />
    </div>
  );
}

function Tile({
  label,
  value,
  unit,
  hint,
  series,
  tone,
  href,
}: {
  label: string;
  value: number;
  unit: string;
  hint: string;
  series?: readonly number[];
  tone: string;
  href: string;
}) {
  // Delta: this week against the week before, from the fortnight.
  const delta = series && series.length >= 14 ? sum(series.slice(7)) - sum(series.slice(0, 7)) : null;
  return (
    <Link href={href} className="panel group flex flex-col gap-2 px-4 py-3 transition-colors hover:bg-panel-raised/70">
      <div className="flex items-baseline justify-between">
        <span className="eyebrow">{label}</span>
        {delta !== null ? (
          <span className={clsx('text-[11px] tabular', delta > 0 ? 'text-state-completed' : delta < 0 ? 'text-state-failed' : 'text-text-faint')}>
            {delta > 0 ? '▲' : delta < 0 ? '▼' : '–'} {Math.abs(delta)} vs last week
          </span>
        ) : null}
      </div>
      <div className="flex items-baseline gap-2">
        <span className="font-display text-3xl font-semibold tabular text-text">{value}</span>
        <span className="text-[11px] text-text-dim">{unit}</span>
      </div>
      {series ? <Sparkline values={series} className={tone} /> : <div className="h-9" />}
      <span className="truncate text-[11px] text-text-faint">{hint}</span>
    </Link>
  );
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
