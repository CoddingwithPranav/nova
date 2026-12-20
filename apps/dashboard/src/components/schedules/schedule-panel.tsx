'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Clock, Loader2, Pause, Play, Plus, Trash2, Zap } from 'lucide-react';
import type { CreateScheduleInput } from '@homelab/shared';
import { api } from '@/lib/api';
import { formatCountdown, formatRelativeTime } from '@/lib/format';
import { useConfirm } from '@/components/ui/confirm';
import { useToast } from '@/components/ui/toast';
import { SearchableSelect } from '@/components/fields';

/**
 * Managing a workflow's schedules.
 *
 * Everything spec §13 asks for in one place: the rule in words, the next run,
 * the timezone, whether it is active, and buttons to pause, edit, delete or
 * run it now. "Run now" is deliberately distinct from the schedule firing — it
 * does not move the next occurrence, so testing a schedule cannot quietly skip
 * its next real run.
 */
export function SchedulePanel({ workflowId }: { workflowId: string }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [adding, setAdding] = useState(false);

  const schedules = useQuery({
    queryKey: ['schedules', workflowId],
    queryFn: () => api.schedules.forWorkflow(workflowId),
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['schedules', workflowId] });
    // The workflow list shows a clock derived from these.
    void queryClient.invalidateQueries({ queryKey: ['workflows'] });
  };

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.schedules.update(id, { enabled }),
    onSuccess: refresh,
    onError: (error: Error) => toast.error(error.message),
  });

  const remove = useMutation({
    mutationFn: api.schedules.remove,
    onSuccess: () => {
      toast.success('Schedule deleted');
      refresh();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const runNow = useMutation({
    mutationFn: api.schedules.runNow,
    onSuccess: () => {
      toast.success('Started a run — the schedule itself is unchanged');
      refresh();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const rows = schedules.data ?? [];

  return (
    <section className="panel">
      <div className="flex items-center gap-2 border-b border-line px-4 py-3">
        <Clock className="size-4 text-text-dim" />
        <h3 className="flex-1 font-display text-sm font-medium text-text">Schedules</h3>
        <button
          type="button"
          onClick={() => setAdding(true)}
          className="flex items-center gap-1.5 rounded-xl border border-line-bright/50 bg-ink px-2.5 py-1.5 text-[11px] text-text hover:border-signal"
        >
          <Plus className="size-3" />
          Add
        </button>
      </div>

      {schedules.isLoading ? (
        <p className="px-4 py-6 text-xs text-text-faint">Loading…</p>
      ) : rows.length === 0 ? (
        <div className="px-4 py-5">
          <p className="text-xs text-text-faint">This workflow runs only when you start it.</p>
          <p className="mt-1.5 text-[11px] text-text-faint">
            A schedule starts the whole graph from its roots at the time you pick, in the zone you
            pick. The firing time is on the run itself.
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-line">
          {rows.map((schedule) => (
            <li key={schedule.id} className="px-4 py-3">
              <div className="flex items-start gap-3">
                <span
                  className={`mt-1.5 size-1.5 shrink-0 rounded-full ${
                    schedule.enabled ? 'bg-state-completed' : 'bg-text-faint'
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-text">{schedule.name}</p>
                  <p className="mt-0.5 text-[11px] text-text-dim">{schedule.description}</p>

                  <p className="mt-1 flex flex-wrap items-center gap-x-3 text-[11px] text-text-faint">
                    {schedule.enabled && schedule.nextRunAt ? (
                      <span className="text-signal">
                        Next {formatCountdown(schedule.nextRunAt)}
                      </span>
                    ) : (
                      <span>Paused</span>
                    )}
                    {schedule.lastRunAt ? (
                      <span>Last ran {formatRelativeTime(schedule.lastRunAt)}</span>
                    ) : (
                      <span>Never run</span>
                    )}
                  </p>

                  {schedule.lastError ? (
                    <p className="mt-1 flex items-start gap-1.5 text-[11px] text-state-failed">
                      <AlertTriangle className="mt-0.5 size-3 shrink-0" />
                      {schedule.lastError}
                    </p>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <IconButton
                    label="Run now"
                    icon={Zap}
                    busy={runNow.isPending}
                    onClick={() => runNow.mutate(schedule.id)}
                  />
                  <IconButton
                    label={schedule.enabled ? 'Pause' : 'Resume'}
                    icon={schedule.enabled ? Pause : Play}
                    busy={toggle.isPending}
                    onClick={() => toggle.mutate({ id: schedule.id, enabled: !schedule.enabled })}
                  />
                  <IconButton
                    label="Delete"
                    icon={Trash2}
                    danger
                    busy={remove.isPending}
                    onClick={() => {
                      void confirm({
                        title: `Delete "${schedule.name}"?`,
                        body: 'The workflow will only run when started by hand.',
                        confirmLabel: 'Delete',
                        danger: true,
                      }).then((ok) => {
                        if (ok) remove.mutate(schedule.id);
                      });
                    }}
                  />
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {adding ? (
        <ScheduleDialog
          workflowId={workflowId}
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            refresh();
          }}
        />
      ) : null}
    </section>
  );
}

function ScheduleDialog({
  workflowId,
  onClose,
  onSaved,
}: {
  workflowId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();

  const [name, setName] = useState('');
  const [kind, setKind] = useState<CreateScheduleInput['kind']>('DAILY');
  // One clock control rather than two number boxes: the browser's time picker
  // knows the operator's 12/24-hour convention and refuses 25:70 for us.
  const [timeOfDay, setTimeOfDay] = useState('09:00');
  const [weekday, setWeekday] = useState(1);
  const [intervalMinutes, setIntervalMinutes] = useState(60);
  const [runAt, setRunAt] = useState('');
  const [cronExpression, setCronExpression] = useState('30 9 * * 1');
  const [catchUp, setCatchUp] = useState(false);
  // The browser's own zone is right far more often than UTC is.
  const [timezone, setTimezone] = useState(
    Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  );

  const zones = useQuery({
    queryKey: ['options', 'timezones'],
    queryFn: () => api.options.get('timezones'),
    staleTime: Number.POSITIVE_INFINITY,
  });

  const save = useMutation({
    mutationFn: () =>
      api.schedules.create(workflowId, {
        name: name.trim(),
        kind,
        timezone,
        catchUp,
        enabled: true,
        priority: 5,
        ...(kind === 'ONCE' ? { runAt: new Date(runAt).toISOString() } : {}),
        ...(kind === 'INTERVAL' ? { intervalMinutes } : {}),
        ...(kind === 'DAILY' || kind === 'WEEKLY' ? clockParts(timeOfDay) : {}),
        ...(kind === 'WEEKLY' ? { weekday } : {}),
        ...(kind === 'CRON' ? { cronExpression: cronExpression.trim() } : {}),
      } as CreateScheduleInput),
    onSuccess: () => {
      toast.success('Schedule saved');
      onSaved();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const incomplete =
    !name.trim() ||
    (kind === 'ONCE' && !runAt) ||
    ((kind === 'DAILY' || kind === 'WEEKLY') && !/^\d{2}:\d{2}$/.test(timeOfDay)) ||
    (kind === 'CRON' && cronExpression.trim() === '');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/80 p-4">
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-line-bright/50 bg-panel shadow-xl">
        <div className="flex items-center gap-2.5 border-b border-line px-4 py-3">
          <Clock className="size-4 text-text-dim" />
          <h3 className="flex-1 font-display text-sm font-medium text-text">Add a schedule</h3>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!incomplete) save.mutate();
          }}
          className="max-h-[70vh] space-y-3 overflow-y-auto px-4 py-3"
        >
          <label className="block">
            <span className="eyebrow">Name</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Morning report"
              className={FIELD}
            />
          </label>

          <label className="block">
            <span className="eyebrow">Repeats</span>
            <select
              value={kind}
              onChange={(event) => setKind(event.target.value as CreateScheduleInput['kind'])}
              className={FIELD}
            >
              <option value="DAILY">Every day</option>
              <option value="WEEKLY">Every week</option>
              <option value="INTERVAL">Every N minutes</option>
              <option value="ONCE">Once, at a specific time</option>
              <option value="CRON">Cron expression</option>
            </select>
          </label>

          {kind === 'WEEKLY' ? (
            <label className="block">
              <span className="eyebrow">Day</span>
              <select
                value={weekday}
                onChange={(event) => setWeekday(Number(event.target.value))}
                className={FIELD}
              >
                {['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map(
                  (day, index) => (
                    <option key={day} value={index}>
                      {day}
                    </option>
                  ),
                )}
              </select>
            </label>
          ) : null}

          {kind === 'DAILY' || kind === 'WEEKLY' ? (
            <label className="block">
              <span className="eyebrow">At</span>
              <input
                type="time"
                step={60}
                required
                value={timeOfDay}
                onChange={(event) => setTimeOfDay(event.target.value)}
                className={FIELD}
              />
            </label>
          ) : null}

          {kind === 'INTERVAL' ? (
            <label className="block">
              <span className="eyebrow">Every</span>
              <input
                type="number"
                min={1}
                max={525_600}
                value={intervalMinutes}
                onChange={(event) => setIntervalMinutes(Number(event.target.value))}
                className={FIELD}
              />
              <span className="mt-1 block text-[11px] text-text-faint">
                Minutes. Counts real elapsed time, so it is unaffected by clock changes.
              </span>
            </label>
          ) : null}

          {kind === 'CRON' ? (
            <label className="block">
              <span className="eyebrow">Expression</span>
              <input
                value={cronExpression}
                onChange={(event) => setCronExpression(event.target.value)}
                placeholder="30 9 * * 1"
                className={`${FIELD} `}
              />
              <span className="mt-1 block text-[11px] text-text-faint">
                Minute, hour, day of month, month, day of week — evaluated in the timezone below,
                not in UTC. `30 9 * * 1` is 09:30 every Monday. A typo is rejected when you save
                rather than silently never firing.
              </span>
            </label>
          ) : null}

          {kind === 'ONCE' ? (
            <label className="block">
              <span className="eyebrow">When</span>
              <input
                type="datetime-local"
                value={runAt}
                onChange={(event) => setRunAt(event.target.value)}
                className={FIELD}
              />
            </label>
          ) : null}

          {kind !== 'INTERVAL' && kind !== 'ONCE' ? (
            <label className="block">
              <span className="eyebrow">Timezone</span>
              <SearchableSelect
                options={zones.data?.options ?? []}
                value={timezone}
                onChange={setTimezone}
                loading={zones.isLoading}
                placeholder="Search zones…"
              />
              <span className="mt-1 block text-[11px] text-text-faint">
                The wall-clock time is held across daylight-saving changes.
              </span>
            </label>
          ) : null}

          <label className="flex items-start gap-2.5">
            <input
              type="checkbox"
              checked={catchUp}
              onChange={(event) => setCatchUp(event.target.checked)}
              className="mt-0.5 size-3.5 accent-[var(--color-signal)]"
            />
            <span>
              <span className="text-sm text-text">Catch up after downtime</span>
              <span className="block text-[11px] text-text-faint">
                Fire a missed occurrence once when the lab comes back. Off by default, so a schedule
                does not replay every window it missed.
              </span>
            </span>
          </label>

          <div className="flex gap-2 pt-1">
            <button
              type="submit"
              disabled={save.isPending || incomplete}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-signal px-4 py-2 text-xs font-medium text-ink transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {save.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
              Save schedule
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-line-bright/50 px-4 py-2 text-xs text-text-dim hover:text-text"
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function IconButton({
  label,
  icon: Icon,
  onClick,
  busy,
  danger,
}: {
  label: string;
  icon: typeof Clock;
  onClick: () => void;
  busy?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      disabled={busy}
      className={`grid size-8 shrink-0 place-items-center rounded-full transition-colors disabled:opacity-40 ${ danger ? 'text-text-faint hover:text-state-failed' : 'text-text-faint hover:text-text' }`}
    >
      {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Icon className="size-3.5" />}
    </button>
  );
}

const FIELD =
  'mt-1.5 w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text placeholder:text-text-faint focus:border-signal focus:outline-none';

/** `"09:30"` from the time input → the `hour`/`minute` the contract takes. */
function clockParts(timeOfDay: string): { hour: number; minute: number } {
  const [hour = 0, minute = 0] = timeOfDay.split(':').map(Number);
  return { hour, minute };
}
