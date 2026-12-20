'use client';

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, CalendarClock, ChevronDown, ChevronRight } from 'lucide-react';
import clsx from 'clsx';
import type { ScheduleDto, WorkflowDto } from '@homelab/shared';
import { api } from '@/lib/api';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * The timetable: every scheduled automation takes a turn, one run every
 * `gap` hours round the clock, never on the skipped days (ADR-free — see
 * `nextRotationSlot` in `shared`). Applying it rewrites each ticked
 * workflow's schedule as one seat of the rotation; the settings shown are
 * read back from the seats themselves, so there is no second copy to drift.
 */
export function TimetablePanel({ workflows }: { workflows: WorkflowDto[] }) {
  const queryClient = useQueryClient();
  const schedules = useQuery({ queryKey: ['schedules'], queryFn: api.schedules.listAll });
  const [open, setOpen] = useState(false);

  const current = useMemo(() => currentTimetable(schedules.data ?? []), [schedules.data]);
  const scheduled = useMemo(() => workflows.filter((workflow) => workflow.schedule), [workflows]);

  const [gapHours, setGapHours] = useState(2);
  const [skip, setSkip] = useState<number[]>([6]);
  const [startLocal, setStartLocal] = useState(() => toLocalInput(nextWholeHour()));
  const [order, setOrder] = useState<string[]>([]);
  const [included, setIncluded] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<string | null>(null);

  // Seed the form from what is applied, once the rows arrive.
  useEffect(() => {
    if (!schedules.data) return;
    if (current) {
      setGapHours(current.gapMinutes / 60);
      setSkip(current.skipWeekdays);
    }
    const seated = current?.workflowIds.filter((id) => scheduled.some((w) => w.id === id)) ?? [];
    const rest = scheduled
      .filter((workflow) => !seated.includes(workflow.id))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((workflow) => workflow.id);
    setOrder([...seated, ...rest]);
    // A timetable already applied keeps its members; none yet offers them all.
    setIncluded(new Set(seated.length > 0 ? seated : rest));
  }, [schedules.data, current, scheduled]);

  const apply = useMutation({
    mutationFn: () =>
      api.schedules.timetable({
        workflowIds: order.filter((id) => included.has(id)),
        gapMinutes: Math.round(gapHours * 60),
        skipWeekdays: skip,
        startAt: new Date(startLocal).toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    onSuccess: (rows) => {
      setMessage(`Applied to ${rows.length} automation${rows.length === 1 ? '' : 's'}.`);
      void queryClient.invalidateQueries({ queryKey: ['workflows'] });
      void queryClient.invalidateQueries({ queryKey: ['schedules'] });
    },
    onError: (cause: unknown) => setMessage(cause instanceof Error ? cause.message : 'Could not apply the timetable.'),
  });

  const count = order.filter((id) => included.has(id)).length;
  const gapValid = gapHours >= 0.25 && gapHours <= 168;
  const cycleHours = count * gapHours;
  const names = new Map(workflows.map((workflow) => [workflow.id, workflow.name]));
  const nextBy = new Map(
    (schedules.data ?? []).filter((row) => row.kind === 'ROTATION' && row.enabled).map((row) => [row.workflowId, row.nextRunAt]),
  );

  const move = (index: number, by: number) => {
    const target = index + by;
    if (target < 0 || target >= order.length) return;
    const next = [...order];
    [next[index], next[target]] = [next[target]!, next[index]!];
    setOrder(next);
  };

  if (scheduled.length === 0) return null;

  return (
    <section className="panel mb-4">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 px-4 py-2.5 text-left"
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <CalendarClock size={13} strokeWidth={1.75} className="text-signal" />
        <span className="font-display text-sm text-text">Timetable</span>
        <span className="truncate text-[11px] text-text-faint">
          {current
            ? `${current.workflowIds.length} automations take turns · one every ${formatHours(current.gapMinutes / 60)} · never on ${current.skipWeekdays.map((day) => DAYS[day]).join(', ') || '—'}`
            : 'Not set — each automation keeps its own schedule'}
        </span>
      </button>

      {open ? (
        <div className="border-t border-line px-4 py-3">
          <div className="flex flex-wrap items-end gap-4">
            <label className="flex flex-col gap-1">
              <span className="eyebrow">Gap between runs (hours)</span>
              <input
                type="number"
                min={0.25}
                max={168}
                step={0.25}
                value={gapHours}
                onChange={(event) => setGapHours(Number(event.target.value))}
                className="w-28 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="eyebrow">First run</span>
              <input
                type="datetime-local"
                value={startLocal}
                onChange={(event) => setStartLocal(event.target.value)}
                className="rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text"
              />
            </label>
            <div className="flex flex-col gap-1">
              <span className="eyebrow">Never run on</span>
              <div className="flex gap-1">
                {DAYS.map((day, index) => (
                  <button
                    key={day}
                    type="button"
                    onClick={() =>
                      setSkip((now) => (now.includes(index) ? now.filter((d) => d !== index) : [...now, index].sort()))
                    }
                    disabled={!skip.includes(index) && skip.length >= 6}
                    className={clsx(
                      'rounded-full border px-2 py-1 text-[11px] transition-colors',
                      skip.includes(index)
                        ? 'border-state-failed/50 bg-state-failed/10 text-state-failed'
                        : 'border-line text-text-dim hover:border-signal',
                    )}
                  >
                    {day}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <p className="mt-3 text-[11px] text-text-faint">
            One automation runs every {formatHours(gapHours)}, in the order below, round the clock
            {skip.length ? `, skipping ${skip.map((d) => DAYS[d]).join(', ')}` : ''}. With {count}{' '}
            in the rotation each one comes round every {formatHours(cycleHours)}
            {cycleHours > 24 ? ' — less than once a day' : ''}.
          </p>

          <ol className="mt-3 max-h-80 divide-y divide-line overflow-y-auto rounded-2xl border border-line-bright/50">
            {order.map((id, index) => (
              <li key={id} className="flex items-center gap-2 px-3 py-1.5">
                <input
                  type="checkbox"
                  checked={included.has(id)}
                  aria-label={`Include ${names.get(id) ?? id}`}
                  onChange={() =>
                    setIncluded((now) => {
                      const next = new Set(now);
                      if (next.has(id)) next.delete(id);
                      else next.add(id);
                      return next;
                    })
                  }
                  className="size-3.5 accent-signal"
                />
                <span className="w-6 text-[11px] text-text-faint">{index + 1}</span>
                <span className={clsx('min-w-0 flex-1 truncate text-xs', included.has(id) ? 'text-text' : 'text-text-faint line-through')}>
                  {names.get(id) ?? id}
                </span>
                <span className="text-[11px] text-text-faint">
                  {nextBy.get(id) ? new Date(nextBy.get(id)!).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : ''}
                </span>
                <button type="button" aria-label="Move up" onClick={() => move(index, -1)} className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal">
                  <ArrowUp size={12} />
                </button>
                <button type="button" aria-label="Move down" onClick={() => move(index, 1)} className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal">
                  <ArrowDown size={12} />
                </button>
              </li>
            ))}
          </ol>

          <div className="mt-3 flex items-center gap-3">
            <button
              type="button"
              onClick={() => {
                setMessage(null);
                apply.mutate();
              }}
              disabled={apply.isPending || count === 0 || !gapValid || !startLocal}
              className="rounded-full bg-signal px-3 py-1.5 text-xs font-medium text-ink transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              Apply to {count} automation{count === 1 ? '' : 's'}
            </button>
            {message ? <span className="text-[11px] text-text-dim">{message}</span> : null}
          </div>
          <p className="mt-2 text-[11px] text-text-faint">
            Unticked automations keep the schedule they have. A workflow with more than one schedule keeps
            only its first, as its turn; the rest are paused.
          </p>
        </div>
      ) : null}
    </section>
  );
}

/** The applied timetable, read back from its seats — the largest rotation, in seat order. */
function currentTimetable(rows: ScheduleDto[]) {
  const seats = rows.filter((row) => row.kind === 'ROTATION' && row.enabled && row.rotationIndex !== null);
  if (seats.length === 0) return null;
  const first = seats[0]!;
  return {
    gapMinutes: first.intervalMinutes ?? 120,
    skipWeekdays: first.skipWeekdays,
    workflowIds: [...seats].sort((a, b) => (a.rotationIndex ?? 0) - (b.rotationIndex ?? 0)).map((row) => row.workflowId),
  };
}

function nextWholeHour(): Date {
  const date = new Date();
  date.setMinutes(0, 0, 0);
  date.setHours(date.getHours() + 1);
  return date;
}

/** A `datetime-local` value in the browser's zone. */
function toLocalInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatHours(hours: number): string {
  if (!Number.isFinite(hours)) return '—';
  if (hours < 1) return `${Math.round(hours * 60)} min`;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(2)} h`;
}
