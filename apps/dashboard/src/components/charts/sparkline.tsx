'use client';

/**
 * A small area+line for a short series — a KPI tile's trend.
 *
 * Draws in `currentColor`, so the caller picks the tone with a text class and
 * every theme follows (CLAUDE.md: a literal colour opts out of every theme).
 * Pure SVG, like `growth-chart.tsx`; no chart library.
 */
export function Sparkline({
  values,
  className,
  height = 36,
}: {
  values: readonly number[];
  className?: string;
  height?: number;
}) {
  const W = 120;
  const H = height;
  if (values.length < 2) return <div style={{ height }} />;
  const max = Math.max(1, ...values);
  const step = W / (values.length - 1);
  const x = (i: number) => i * step;
  const y = (v: number) => H - 3 - (v / max) * (H - 6);
  const line = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${line} L${W},${H} L0,${H} Z`;
  const id = `spark-${Math.round(max)}-${values.length}`;
  const last = values[values.length - 1] ?? 0;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={className} style={{ height, width: '100%' }} aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity="0.28" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      <circle cx={x(values.length - 1)} cy={y(last)} r="2" fill="currentColor" />
    </svg>
  );
}
