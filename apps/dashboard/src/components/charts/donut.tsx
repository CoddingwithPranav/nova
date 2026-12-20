'use client';

import clsx from 'clsx';

export interface DonutSegment {
  label: string;
  value: number;
  /** A text-colour class — `text-state-completed`, `text-signal` — never a literal colour. */
  tone: string;
}

/**
 * A donut with its legend. Each segment is drawn in `currentColor` inside a
 * `<g>` carrying the tone class, so the palette is the theme's.
 */
export function Donut({
  segments,
  centre,
  caption,
  format = (value) => String(value),
}: {
  segments: readonly DonutSegment[];
  /** The number in the middle — usually the total. */
  centre: string;
  caption: string;
  format?: (value: number) => string;
}) {
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  const R = 42;
  const C = 2 * Math.PI * R;
  let offset = 0;
  return (
    <div className="flex items-center gap-5">
      <svg viewBox="0 0 100 100" className="size-28 shrink-0 -rotate-90" role="img" aria-label={caption}>
        <circle cx="50" cy="50" r={R} fill="none" strokeWidth="10" className="stroke-line" />
        {total > 0
          ? segments
              .filter((segment) => segment.value > 0)
              .map((segment) => {
                const length = (segment.value / total) * C;
                const dash = `${length} ${C - length}`;
                const element = (
                  <g key={segment.label} className={segment.tone}>
                    <circle cx="50" cy="50" r={R} fill="none" stroke="currentColor" strokeWidth="10" strokeDasharray={dash} strokeDashoffset={-offset} />
                  </g>
                );
                offset += length;
                return element;
              })
          : null}
        <text x="50" y="50" transform="rotate(90 50 50)" textAnchor="middle" dominantBaseline="central" className="fill-text font-display" fontSize="20" fontWeight="600">
          {centre}
        </text>
      </svg>
      <ul className="min-w-0 flex-1 space-y-1 text-xs">
        {segments.map((segment) => (
          <li key={segment.label} className="flex items-center gap-2">
            <span className={clsx('size-2 shrink-0 rounded-full bg-current', segment.tone)} />
            <span className="min-w-0 flex-1 truncate text-text-dim">{segment.label}</span>
            <span className="tabular text-text">{format(segment.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
