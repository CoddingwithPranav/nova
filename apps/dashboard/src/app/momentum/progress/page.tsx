'use client';

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { REGIONS, REGION_IDS, type Region } from '@homelab/shared';
import { mo, type MoProgress } from '@/lib/momentum-api';
import { Segmented } from '@/components/ui/segmented';
import { Skeleton } from '@/components/ui/skeleton';
import { tone } from '@/components/glyph';

const fmt = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/**
 * Four honest views (spec §11). Daily Momentum is the one that can go below
 * zero — it is about consistency. Growth only climbs, because what you have
 * learned and built does not disappear. Balance is never a score.
 */
export default function ProgressPage() {
  const [days, setDays] = useState<'30' | '90' | '365'>('90');
  const query = useQuery({ queryKey: ['mo', 'progress', days], queryFn: () => mo.progress(Number(days)) });
  const data = query.data;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-display text-[20px] font-semibold text-text">Your progress</h2>
        <Segmented label="Range" className="ml-auto" value={days} onChange={setDays} segments={[{ id: '30', label: '30 days' }, { id: '90', label: '90 days' }, { id: '365', label: 'Year' }]} />
      </div>
      {!data ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-72 rounded-[22px]" />
          ))}
        </div>
      ) : (
        <>
          <div className="tabular grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Figure label="Level" value={`${data.level.level}`} sub={data.level.title} />
            <Figure label="Total XP" value={data.level.xp.toLocaleString()} sub="never goes down" />
            <Figure label="Days of momentum" value={String(data.run)} sub="rest days keep it" />
            <Figure label="Active days" value={String(data.days.filter((day) => day.done + day.started > 0).length)} sub={`of the last ${data.days.length}`} />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title="Daily Momentum" note="Done +1 · started +½ · missed −1 · rest 0">
              <MomentumBars data={data} />
            </Panel>
            <Panel title="Long-term growth" note="Everything you have earned, added up">
              <GrowthChart data={data} />
            </Panel>
            <Panel title="Consistency" note="Share of quests done, by week">
              <Consistency data={data} />
            </Panel>
            <Panel title="Life balance" note="Effort across the last 30 days">
              <Balance data={data} />
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}

function Figure({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="panel rounded-[20px] px-4 py-3">
      <div className="text-[11px] font-medium text-text-faint">{label}</div>
      <div className="mt-0.5 font-display text-[26px] font-semibold text-text">{value}</div>
      <div className="text-[11px] text-text-faint">{sub}</div>
    </div>
  );
}

function Panel({ title, note, children }: { title: string; note: string; children: React.ReactNode }) {
  return (
    <section className="panel rounded-[22px] p-4">
      <div className="mb-3">
        <h3 className="text-[14px] font-semibold text-text">{title}</h3>
        <p className="text-[11px] text-text-faint">{note}</p>
      </div>
      {children}
    </section>
  );
}

function MomentumBars({ data }: { data: MoProgress }) {
  const [hover, setHover] = useState<number | null>(null);
  const points = data.momentum;
  const max = Math.max(1, ...points.map((point) => Math.abs(point.value)));
  const W = 600;
  const H = 180;
  const mid = H / 2;
  const bw = W / Math.max(1, points.length);
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-44 w-full" preserveAspectRatio="none" onMouseLeave={() => setHover(null)} role="img" aria-label="Daily momentum">
        <line x1="0" x2={W} y1={mid} y2={mid} stroke="var(--color-line-bright)" strokeWidth="1" />
        {points.map((point, index) => {
          const h = (Math.abs(point.value) / max) * (mid - 6);
          const positive = point.value >= 0;
          return (
            <rect
              key={point.date}
              x={index * bw + bw * 0.15}
              width={Math.max(1, bw * 0.7)}
              y={positive ? mid - h : mid}
              height={Math.max(point.value === 0 ? 0 : 1.5, h)}
              rx="1"
              fill={tone(positive ? 'state-completed' : 'state-cancelled')}
              opacity={hover === null || hover === index ? 1 : 0.45}
              onMouseEnter={() => setHover(index)}
            />
          );
        })}
      </svg>
      {hover !== null ? (
        <div className="tabular pointer-events-none absolute left-2 top-0 rounded-lg bg-panel-raised px-2 py-1 text-[11px] text-text">
          {fmt(points[hover]!.date)} · {points[hover]!.value > 0 ? '+' : ''}
          {points[hover]!.value}
        </div>
      ) : null}
    </div>
  );
}

function GrowthChart({ data }: { data: MoProgress }) {
  const series = data.growth;
  const W = 600;
  const H = 180;
  const max = Math.max(1, ...series.map((point) => point.total));
  const x = (index: number) => (index / Math.max(1, series.length - 1)) * W;
  // Stacked areas per region, bottom to top.
  const layers = useMemo(() => {
    const out: { region: Region; d: string }[] = [];
    const base = series.map(() => 0);
    for (const region of REGION_IDS) {
      const top = series.map((point, index) => base[index]! + (point.regions[region] ?? 0));
      const upper = top.map((value, index) => `${x(index)},${H - (value / max) * (H - 8)}`);
      const lower = base.map((value, index) => `${x(index)},${H - (value / max) * (H - 8)}`).reverse();
      out.push({ region, d: `M${upper.join(' L')} L${lower.join(' L')} Z` });
      top.forEach((value, index) => (base[index] = value));
    }
    return out;
  }, [series, max]);
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-44 w-full" preserveAspectRatio="none" role="img" aria-label="Cumulative growth">
        {layers.map((layer) => (
          <path key={layer.region} d={layer.d} fill={`color-mix(in oklab, ${tone(REGIONS[layer.region].tone)} 55%, transparent)`} stroke={tone(REGIONS[layer.region].tone)} strokeWidth="1" />
        ))}
      </svg>
      <Legend />
    </div>
  );
}

function Legend() {
  return (
    <div className="mt-2 flex flex-wrap gap-3">
      {REGION_IDS.map((region) => (
        <span key={region} className="inline-flex items-center gap-1.5 text-[11px] text-text-dim">
          <span className="size-2 rounded-full" style={{ background: tone(REGIONS[region].tone) }} />
          {REGIONS[region].short}
        </span>
      ))}
    </div>
  );
}

function Consistency({ data }: { data: MoProgress }) {
  const weeks = data.weeks.slice(-13);
  if (weeks.length === 0) return <p className="py-10 text-center text-xs text-text-faint">Your first week will appear here.</p>;
  return (
    <div className="flex h-44 items-end gap-1.5">
      {weeks.map((week) => (
        <div key={week.start} className="flex min-w-0 flex-1 flex-col items-center gap-1" title={`${week.label}: ${week.percent ?? '—'}%${week.recovered ? ' · came back stronger' : ''}`}>
          <span className="tabular text-[10px] text-text-faint">{week.percent ?? '–'}</span>
          <div className="flex h-32 w-full items-end overflow-hidden rounded-md bg-line/50">
            <div className="w-full rounded-md" style={{ height: `${week.percent ?? 0}%`, background: tone(week.recovered ? 'signal' : 'state-completed') }} />
          </div>
          <span className="tabular truncate text-[9px] text-text-faint">{week.start.slice(5)}</span>
          {week.recovered ? <span className="size-1.5 rounded-full bg-signal" aria-label="Recovered" /> : <span className="size-1.5" />}
        </div>
      ))}
    </div>
  );
}

function Balance({ data }: { data: MoProgress }) {
  const size = 220;
  const c = size / 2;
  const r = c - 34;
  const point = (index: number, value: number) => {
    const angle = -Math.PI / 2 + (index / REGION_IDS.length) * Math.PI * 2;
    return [c + Math.cos(angle) * r * value, c + Math.sin(angle) * r * value] as const;
  };
  const shape = REGION_IDS.map((region, index) => point(index, Math.max(0.06, data.balance[region]))).map(([px, py]) => `${px},${py}`).join(' ');
  return (
    <div className="flex flex-wrap items-center justify-center gap-4">
      <svg viewBox={`-36 -6 ${size + 72} ${size + 12}`} className="h-56 w-72" role="img" aria-label="Life balance">
        {[0.25, 0.5, 0.75, 1].map((ring) => (
          <polygon key={ring} points={REGION_IDS.map((_, index) => point(index, ring).join(',')).join(' ')} fill="none" stroke="var(--color-line)" />
        ))}
        <polygon points={shape} fill="color-mix(in oklab, var(--color-signal) 28%, transparent)" stroke="var(--color-signal)" strokeWidth="1.5" />
        {REGION_IDS.map((region, index) => {
          const [lx, ly] = point(index, 1.22);
          return (
            <text key={region} x={lx} y={ly} textAnchor="middle" dominantBaseline="middle" fontSize="10" fill={tone(REGIONS[region].tone)} fontWeight="600">
              {REGIONS[region].short}
            </text>
          );
        })}
      </svg>
      <ul className="tabular space-y-1 text-[12px]">
        {REGION_IDS.map((region) => (
          <li key={region} className="flex items-center gap-2">
            <span className="size-2 rounded-full" style={{ background: tone(REGIONS[region].tone) }} />
            <span className="w-20 text-text-dim">{REGIONS[region].short}</span>
            <span className="text-text">{data.recentXp[region] ?? 0} XP</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
