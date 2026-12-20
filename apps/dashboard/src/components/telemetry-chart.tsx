'use client';

import { useMemo, useState } from 'react';
import type { SystemSample } from '@/lib/api';

/**
 * CPU, memory and GPU load over time.
 *
 * All three series are percentages, so they share one axis — a second scale
 * would make the lines visually comparable when they are not. Series colours
 * come from the validated telemetry triad and match the vitals rail, so a
 * colour means the same thing everywhere in the app.
 */
const SERIES = [
  { key: 'cpuPercent', label: 'CPU', color: 'var(--color-trace-cpu)' },
  { key: 'memoryPercent', label: 'Memory', color: 'var(--color-trace-memory)' },
  { key: 'gpuPercent', label: 'GPU', color: 'var(--color-trace-gpu)' },
] as const;

const WIDTH = 900;
const HEIGHT = 190;
const PAD = { top: 10, right: 44, bottom: 20, left: 30 };

export function TelemetryChart({ samples }: { samples: SystemSample[] }) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  const plot = useMemo(() => {
    const width = WIDTH - PAD.left - PAD.right;
    const height = HEIGHT - PAD.top - PAD.bottom;
    const step = samples.length > 1 ? width / (samples.length - 1) : 0;

    const x = (index: number) => PAD.left + index * step;
    const y = (value: number) =>
      PAD.top + height - (Math.min(100, Math.max(0, value)) / 100) * height;

    return { width, height, x, y };
  }, [samples.length]);

  if (samples.length < 2) {
    return (
      <p className="px-4 py-10 text-center text-sm text-text-faint">
        Collecting samples. The chart appears once the API has recorded a few minutes of history.
      </p>
    );
  }

  const hovered = hoverIndex !== null ? samples[hoverIndex] : null;
  const endLabels = deOverlap(
    SERIES.map((series) => {
      const last = samples[samples.length - 1];
      return {
        key: series.key,
        label: series.label,
        color: series.color,
        y: plot.y(toNumber(last ? last[series.key] : 0)),
      };
    }),
  );

  return (
    <div className="px-4 py-3">
      <div className="mb-2 flex flex-wrap items-center gap-4">
        {SERIES.map((series) => (
          <span key={series.key} className="flex items-center gap-1.5">
            <span
              aria-hidden
              className="h-0.5 w-3 rounded-full"
              style={{ backgroundColor: series.color }}
            />
            <span className="eyebrow">{series.label}</span>
            {hovered ? (
              <span className="tabular text-[11px] text-text">
                {formatValue(hovered[series.key])}
              </span>
            ) : null}
          </span>
        ))}
        <span className="tabular ml-auto text-[11px] text-text-faint">
          {hovered ? new Date(hovered.createdAt).toLocaleTimeString() : `${samples.length} samples`}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="w-full"
        role="img"
        aria-label="CPU, memory and GPU load over time"
        onMouseLeave={() => setHoverIndex(null)}
        onMouseMove={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          const ratio = (event.clientX - bounds.left) / bounds.width;
          const svgX = ratio * WIDTH - PAD.left;
          const index = Math.round((svgX / plot.width) * (samples.length - 1));
          setHoverIndex(Math.min(samples.length - 1, Math.max(0, index)));
        }}
      >
        {/* Recessive gridlines: reference, not content. */}
        {[0, 25, 50, 75, 100].map((tick) => (
          <g key={tick}>
            <line
              x1={PAD.left}
              x2={WIDTH - PAD.right}
              y1={plot.y(tick)}
              y2={plot.y(tick)}
              stroke="var(--color-line)"
              strokeWidth="1"
            />
            <text
              x={PAD.left - 6}
              y={plot.y(tick) + 3}
              textAnchor="end"
              className="tabular"
              fill="var(--color-text-faint)"
              fontSize="9"
            >
              {tick}
            </text>
          </g>
        ))}

        {SERIES.map((series) => (
          <polyline
            key={series.key}
            points={samples
              .map((sample, index) => `${plot.x(index)},${plot.y(toNumber(sample[series.key]))}`)
              .join(' ')}
            fill="none"
            stroke={series.color}
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}

        {/* Direct labels at the series ends — identity never rests on colour alone.
            Series that finish at similar values would print on top of each
            other, so the labels are pushed apart before drawing. */}
        {endLabels.map((label) => (
          <text
            key={label.key}
            x={WIDTH - PAD.right + 6}
            y={label.y + 3}
            className="tabular"
            fill={label.color}
            fontSize="10"
          >
            {label.label}
          </text>
        ))}

        {hoverIndex !== null ? (
          <>
            <line
              x1={plot.x(hoverIndex)}
              x2={plot.x(hoverIndex)}
              y1={PAD.top}
              y2={HEIGHT - PAD.bottom}
              stroke="var(--color-line-bright)"
              strokeWidth="1"
            />
            {SERIES.map((series) => {
              const sample = samples[hoverIndex];
              if (!sample) return null;
              return (
                <circle
                  key={series.key}
                  cx={plot.x(hoverIndex)}
                  cy={plot.y(toNumber(sample[series.key]))}
                  r="3.5"
                  fill={series.color}
                  stroke="var(--color-panel)"
                  strokeWidth="2"
                />
              );
            })}
          </>
        ) : null}
      </svg>
    </div>
  );
}

function toNumber(value: number | null): number {
  return typeof value === 'number' ? value : 0;
}

function formatValue(value: number | null): string {
  return typeof value === 'number' ? `${value.toFixed(0)}%` : '—';
}

interface EndLabel {
  key: string;
  label: string;
  color: string;
  y: number;
}

/** Minimum vertical gap between two end labels, in SVG units. */
const LABEL_GAP = 12;

/**
 * Nudges labels apart from the top down so none overlap, then clamps the last
 * one inside the plot. Idle series all sit at 0 and would otherwise print on
 * top of each other.
 */
function deOverlap(labels: EndLabel[]): EndLabel[] {
  const sorted = [...labels].sort((a, b) => a.y - b.y);

  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1];
    const current = sorted[index];
    if (!previous || !current) continue;
    if (current.y - previous.y < LABEL_GAP) {
      current.y = previous.y + LABEL_GAP;
    }
  }

  const overflow = (sorted.at(-1)?.y ?? 0) - (HEIGHT - PAD.bottom);
  if (overflow > 0) {
    for (const label of sorted) label.y -= overflow;
  }

  return sorted;
}
