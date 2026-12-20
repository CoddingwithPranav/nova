'use client';

import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { addDays, type StatusCategory, type WbCardDto } from '@homelab/shared';
import { Segmented } from '../ui/segmented';
import { PriorityIcon, TypeGlyph } from './atoms';
import { useQuickCapture } from './quick-capture';

type Mode = 'month' | 'week' | 'day';
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function mondayOf(day: string): string {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
}

/**
 * Cards by due date — a month, a week or a day. A card with a start date
 * shows across its span in the week and day views; the + on a day captures a
 * card due that day.
 */
export function CalendarView({
  cards,
  today,
  categoryOf,
  onOpen,
  projectId,
}: {
  cards: WbCardDto[];
  today: string;
  categoryOf: (statusId: string | null) => StatusCategory | undefined;
  onOpen: (card: WbCardDto) => void;
  projectId?: string;
}) {
  const capture = useQuickCapture();
  const [mode, setMode] = useState<Mode>('month');
  const [anchor, setAnchor] = useState(today);

  const byDay = useMemo(() => {
    const map = new Map<string, WbCardDto[]>();
    for (const card of cards) {
      const due = card.dueDate?.slice(0, 10);
      if (!due) continue;
      const start = card.startDate?.slice(0, 10);
      const days: string[] = [];
      if (start && start < due && mode !== 'month') {
        for (let day = start; day <= due && days.length < 60; day = addDays(day, 1)) days.push(day);
      } else days.push(due);
      for (const day of days) map.set(day, [...(map.get(day) ?? []), card]);
    }
    return map;
  }, [cards, mode]);

  const days = useMemo(() => {
    if (mode === 'day') return [anchor];
    if (mode === 'week') return Array.from({ length: 7 }, (_, index) => addDays(mondayOf(anchor), index));
    const first = `${anchor.slice(0, 7)}-01`;
    const start = mondayOf(first);
    return Array.from({ length: 42 }, (_, index) => addDays(start, index));
  }, [mode, anchor]);

  const step = (direction: 1 | -1) => {
    if (mode === 'day') setAnchor(addDays(anchor, direction));
    else if (mode === 'week') setAnchor(addDays(anchor, direction * 7));
    else {
      const date = new Date(`${anchor.slice(0, 7)}-15T12:00:00Z`);
      date.setUTCMonth(date.getUTCMonth() + direction);
      setAnchor(date.toISOString().slice(0, 10));
    }
  };

  const title =
    mode === 'month'
      ? new Date(`${anchor}T12:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
      : mode === 'week'
        ? `Week of ${new Date(`${days[0]}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`
        : new Date(`${anchor}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

  const chip = (card: WbCardDto, large = false) => {
    const category = categoryOf(card.statusId);
    const done = category === 'done' || category === 'cancelled';
    return (
      <button
        key={card.id}
        type="button"
        onClick={() => onOpen(card)}
        className={clsx(
          'flex w-full min-w-0 items-center gap-1.5 rounded-lg bg-panel-raised px-1.5 text-left transition-colors hover:bg-panel-raised/70 hover:ring-1 hover:ring-line-bright',
          large ? 'py-2 text-[13px]' : 'py-0.5 text-[11px]',
          done && 'opacity-55',
        )}
      >
        <TypeGlyph type={card.type} size={large ? 13 : 11} />
        <span className={clsx('min-w-0 flex-1 truncate', done ? 'text-text-faint line-through' : 'text-text')}>{card.title}</span>
        {large ? <PriorityIcon priority={card.priority} size={12} /> : null}
      </button>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-label="Previous" onClick={() => step(-1)} className="flex size-8 items-center justify-center rounded-full border border-line text-text-dim hover:text-text">
          <ChevronLeft size={15} />
        </button>
        <button type="button" aria-label="Next" onClick={() => step(1)} className="flex size-8 items-center justify-center rounded-full border border-line text-text-dim hover:text-text">
          <ChevronRight size={15} />
        </button>
        <h2 className="font-display text-[17px] font-semibold text-text">{title}</h2>
        <button type="button" onClick={() => setAnchor(today)} className="h-8 rounded-full px-3 text-xs text-text-dim hover:text-text">
          Today
        </button>
        <Segmented
          label="Calendar range"
          size="sm"
          className="ml-auto"
          value={mode}
          onChange={setMode}
          segments={[
            { id: 'month', label: 'Month' },
            { id: 'week', label: 'Week' },
            { id: 'day', label: 'Day' },
          ]}
        />
      </div>

      {mode === 'day' ? (
        <div className="space-y-1.5 rounded-2xl border border-line p-3">
          {(byDay.get(anchor) ?? []).map((card) => chip(card, true))}
          {(byDay.get(anchor) ?? []).length === 0 ? <p className="py-8 text-center text-[13px] text-text-faint">Nothing due this day.</p> : null}
          <button type="button" onClick={() => capture({ projectId, dueDate: anchor })} className="flex items-center gap-1.5 px-1.5 py-1 text-xs text-text-faint hover:text-signal">
            <Plus size={13} /> Add a card due this day
          </button>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <div className="grid min-w-[700px] grid-cols-7 overflow-hidden rounded-2xl border border-line bg-line [gap:1px]">
            {WEEKDAYS.map((weekday) => (
              <div key={weekday} className="bg-panel/80 px-2 py-1.5 text-[11px] font-medium text-text-faint">
                {weekday}
              </div>
            ))}
            {days.map((day) => {
              const list = byDay.get(day) ?? [];
              const outside = mode === 'month' && day.slice(0, 7) !== anchor.slice(0, 7);
              const isToday = day === today;
              return (
                <div key={day} className={clsx('group flex flex-col gap-1 bg-ink p-1.5', mode === 'week' ? 'min-h-72' : 'min-h-24', outside && 'opacity-45')}>
                  <div className="flex items-center justify-between">
                    <span className={clsx('tabular flex size-6 items-center justify-center rounded-full text-[11px]', isToday ? 'bg-signal font-semibold text-ink' : 'text-text-dim')}>{Number(day.slice(8))}</span>
                    <button type="button" aria-label={`Add a card due ${day}`} onClick={() => capture({ projectId, dueDate: day })} className="flex size-5 items-center justify-center rounded-full text-text-faint opacity-0 hover:text-signal group-hover:opacity-100">
                      <Plus size={12} />
                    </button>
                  </div>
                  {list.slice(0, mode === 'week' ? 12 : 3).map((card) => chip(card))}
                  {list.length > (mode === 'week' ? 12 : 3) ? (
                    <button type="button" onClick={() => (setAnchor(day), setMode('day'))} className="px-1.5 text-left text-[11px] text-text-faint hover:text-text">
                      +{list.length - (mode === 'week' ? 12 : 3)} more
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
