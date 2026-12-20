'use client';

import { useState } from 'react';
import clsx from 'clsx';

/**
 * Vertical bars for a daily series, with a hover readout — the same hover
 * pattern as `growth-chart.tsx`. Bars draw in `currentColor` under the tone
 * class, so every theme follows.
 */
export function Bars({
  values,
  labels,
  tone = 'text-signal',
  height = 120,
  unit = '',
}: {
  values: readonly number[];
  /** One per value; shown on hover. */
  labels: readonly string[];
  tone?: string;
  height?: number;
  unit?: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 300;
  const H = height;
  const max = Math.max(1, ...values);
  const gap = 3;
  const bw = (W - gap * (values.length - 1)) / Math.max(1, values.length);
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ height, width: '100%' }} className={tone} role="img" aria-label="Per-day bars" onMouseLeave={() => setHover(null)}>
        {values.map((value, i) => {
          const h = Math.max(value > 0 ? 2 : 0, (value / max) * (H - 4));
          return (
            <rect
              key={i}
              x={i * (bw + gap)}
              y={H - h}
              width={bw}
              height={h}
              rx="2"
              fill="currentColor"
              opacity={hover === null || hover === i ? 0.9 : 0.35}
              onMouseEnter={() => setHover(i)}
            />
          );
        })}
      </svg>
      <div className={clsx('mt-1 flex justify-between text-[10px] text-text-faint')}>
        <span>{labels[0]}</span>
        <span className="text-text-dim">
          {hover !== null ? `${labels[hover]}: ${values[hover]}${unit}` : `${values.reduce((a, b) => a + b, 0)}${unit} total`}
        </span>
        <span>{labels[labels.length - 1]}</span>
      </div>
    </div>
  );
}
