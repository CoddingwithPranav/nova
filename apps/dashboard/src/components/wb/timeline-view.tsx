'use client';

import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { Diamond } from 'lucide-react';
import { addDays, daysBetween, type StatusCategory, type WbCardDto, type WbProjectDto } from '@homelab/shared';
import { tone } from '../glyph';
import { Segmented } from '../ui/segmented';
import { TypeGlyph } from './atoms';
import type { WbTimeline } from '@/lib/workboard-api';

const DAY_WIDTH = { week: 34, month: 14, quarter: 6 } as const;
type Zoom = keyof typeof DAY_WIDTH;

/**
 * Planned work on a time axis: a bar from start to due for every dated card,
 * milestones as diamonds, and "blocks" relationships drawn as connectors —
 * the dependencies that decide what can start.
 */
export function TimelineView({
  data,
  today,
  projects,
  categoryOf,
  onOpen,
}: {
  data: WbTimeline;
  today: string;
  projects: Map<string, WbProjectDto>;
  categoryOf: (statusId: string | null) => StatusCategory | undefined;
  onOpen: (card: WbCardDto) => void;
}) {
  const [zoom, setZoom] = useState<Zoom>('month');
  const width = DAY_WIDTH[zoom];
  const rows = useMemo(
    () =>
      [...data.cards].sort((a, b) => ((a.startDate ?? a.dueDate)! < (b.startDate ?? b.dueDate)! ? -1 : 1)).map((card) => {
        const end = (card.dueDate ?? card.startDate)!.slice(0, 10);
        const start = (card.startDate ?? card.dueDate)!.slice(0, 10);
        return { card, start: start <= end ? start : end, end };
      }),
    [data.cards],
  );
  const dates = [
    ...rows.flatMap((row) => [row.start, row.end]),
    ...data.milestones.flatMap((milestone) => [milestone.startDate, milestone.dueDate].filter(Boolean).map((value) => value!.slice(0, 10))),
    today,
  ].sort();
  const from = addDays(dates[0] ?? today, -3);
  const to = addDays(dates.at(-1) ?? today, 7);
  const span = Math.max(14, daysBetween(from, to) + 1);
  const x = (day: string) => daysBetween(from, day) * width;
  const ROW = 34;
  const index = new Map(rows.map((row, i) => [row.card.id, i]));

  const months: { label: string; left: number }[] = [];
  for (let i = 0; i < span; i += 1) {
    const day = addDays(from, i);
    if (day.endsWith('-01') || i === 0) months.push({ label: new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', year: '2-digit' }), left: i * width });
  }

  if (rows.length === 0 && data.milestones.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-line px-6 py-14 text-center">
        <p className="text-[13px] text-text">Nothing is scheduled yet.</p>
        <p className="mt-1 text-xs text-text-faint">Give cards a start and due date, or add milestones to a project, and they will appear here.</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <span className="text-xs text-text-faint">
          {rows.length} scheduled · {data.milestones.length} milestones · {data.dependencies.length} dependencies
        </span>
        <Segmented
          label="Zoom"
          size="sm"
          className="ml-auto"
          value={zoom}
          onChange={setZoom}
          segments={[
            { id: 'week', label: 'Weeks' },
            { id: 'month', label: 'Months' },
            { id: 'quarter', label: 'Quarter' },
          ]}
        />
      </div>
      <div className="flex overflow-hidden rounded-2xl border border-line">
        <div className="w-56 shrink-0 border-r border-line bg-panel/50">
          <div className="h-12 border-b border-line px-3 py-3 text-[11px] font-medium text-text-faint">Card</div>
          {data.milestones.length ? <div className="flex h-9 items-center border-b border-line px-3 text-[11px] text-text-faint">Milestones</div> : null}
          {rows.map(({ card }) => (
            <button key={card.id} type="button" onClick={() => onOpen(card)} className="flex w-full items-center gap-2 border-b border-line/50 px-3 text-left hover:bg-panel" style={{ height: ROW }}>
              <TypeGlyph type={card.type} size={12} />
              <span className="tabular text-[10px] text-text-faint">{card.key}</span>
              <span className="truncate text-xs text-text">{card.title}</span>
            </button>
          ))}
        </div>
        <div className="min-w-0 flex-1 overflow-x-auto">
          <div className="relative" style={{ width: span * width }}>
            <div className="relative h-12 border-b border-line">
              {months.map((month) => (
                <span key={month.left} className="absolute top-1.5 border-l border-line pl-1.5 text-[11px] font-medium text-text-dim" style={{ left: month.left }}>
                  {month.label}
                </span>
              ))}
              {zoom !== 'quarter'
                ? Array.from({ length: span }, (_, i) => {
                    const day = addDays(from, i);
                    return zoom === 'week' || new Date(`${day}T12:00:00Z`).getUTCDay() === 1 ? (
                      <span key={day} className="tabular absolute bottom-1 text-[10px] text-text-faint" style={{ left: i * width + 2 }}>
                        {Number(day.slice(8))}
                      </span>
                    ) : null;
                  })
                : null}
            </div>
            <div className="pointer-events-none absolute bottom-0 top-12 w-px bg-signal/70" style={{ left: x(today) + width / 2 }} />
            {data.milestones.length ? (
              <div className="relative h-9 border-b border-line">
                {data.milestones.map((milestone) =>
                  milestone.dueDate ? (
                    <span key={milestone.id} className="absolute top-1/2 flex -translate-y-1/2 items-center gap-1 whitespace-nowrap text-[11px] text-text" style={{ left: x(milestone.dueDate.slice(0, 10)) }} title={milestone.name}>
                      <Diamond size={12} fill={milestone.doneAt ? tone('state-completed') : tone('signal')} style={{ color: milestone.doneAt ? tone('state-completed') : tone('signal') }} />
                      {milestone.name}
                    </span>
                  ) : null,
                )}
              </div>
            ) : null}
            <div className="relative">
              {rows.map(({ card, start, end }) => {
                const project = card.projectId ? projects.get(card.projectId) : undefined;
                const status = project?.statuses.find((entry) => entry.id === card.statusId);
                const done = categoryOf(card.statusId) === 'done';
                const overdue = !done && end < today;
                return (
                  <div key={card.id} className="relative border-b border-line/50" style={{ height: ROW }}>
                    <button
                      type="button"
                      onClick={() => onOpen(card)}
                      title={`${card.title} · ${start} → ${end}`}
                      className={clsx('absolute top-1.5 flex items-center overflow-hidden rounded-lg px-2 text-[11px] font-medium text-ink', done && 'opacity-60')}
                      style={{
                        left: x(start),
                        width: Math.max(width, (daysBetween(start, end) + 1) * width),
                        height: ROW - 12,
                        background: tone(overdue ? 'state-failed' : (status?.color ?? 'signal')),
                      }}
                    >
                      <span className="truncate">{card.title}</span>
                    </button>
                  </div>
                );
              })}
              <svg className="pointer-events-none absolute inset-0 overflow-visible" width={span * width} height={rows.length * ROW}>
                {data.dependencies.map((dependency) => {
                  const fromRow = index.get(dependency.fromId);
                  const toRow = index.get(dependency.toId);
                  if (fromRow === undefined || toRow === undefined) return null;
                  const a = rows[fromRow]!;
                  const b = rows[toRow]!;
                  const x1 = x(a.end) + width;
                  const y1 = fromRow * ROW + ROW / 2;
                  const x2 = x(b.start);
                  const y2 = toRow * ROW + ROW / 2;
                  const mid = Math.max(x1 + 8, (x1 + x2) / 2);
                  return (
                    <path key={dependency.id} d={`M${x1} ${y1} H${mid} V${y2} H${x2}`} fill="none" stroke={tone('state-cancelled')} strokeWidth="1.5" strokeDasharray="3 2" markerEnd="url(#wb-arrow)" />
                  );
                })}
                <defs>
                  <marker id="wb-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                    <path d="M0 0 8 4 0 8Z" fill={tone('state-cancelled')} />
                  </marker>
                </defs>
              </svg>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
