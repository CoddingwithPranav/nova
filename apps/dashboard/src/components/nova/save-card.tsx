'use client';

import { useState } from 'react';
import clsx from 'clsx';
import { Bookmark } from 'lucide-react';
import type { NovaSaveAnswer, NovaSaveProposal, NovaScheduleChoice } from '@homelab/shared';
import { Button } from '@/components/ui/button';

/**
 * Keep the automation Nova just ran, or let it go.
 *
 * Nova runs a multi-step request as a draft: it does the work, reports the
 * result, and only then asks. So this card appears after the answer, when
 * the operator can judge whether it was worth keeping. The name is Nova's
 * suggestion and editable; a schedule is offered only if she thought the
 * request recurs, and can be added or removed here. Discard deletes the draft
 * now; ignoring the card keeps nothing and the draft expires in a week.
 */

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
type Repeat = 'none' | 'DAILY' | 'WEEKLY' | 'INTERVAL';

export function SaveCard({
  proposal,
  onAnswer,
}: {
  proposal: NovaSaveProposal;
  onAnswer: (save: NovaSaveAnswer | null) => void;
}) {
  const zone = proposal.schedule?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [name, setName] = useState(proposal.name);
  const [repeat, setRepeat] = useState<Repeat>(proposal.schedule?.kind ?? 'none');
  const [time, setTime] = useState(
    `${String(proposal.schedule?.hour ?? 7).padStart(2, '0')}:${String(proposal.schedule?.minute ?? 0).padStart(2, '0')}`,
  );
  const [weekday, setWeekday] = useState(proposal.schedule?.weekday ?? 1);
  const [every, setEvery] = useState(proposal.schedule?.intervalMinutes ?? 60);

  const schedule = (): NovaScheduleChoice | null => {
    if (repeat === 'none') return null;
    const [hour, minute] = time.split(':').map(Number);
    if (repeat === 'INTERVAL') return { kind: 'INTERVAL', intervalMinutes: every, timezone: zone };
    return {
      kind: repeat,
      hour: hour ?? 7,
      minute: minute ?? 0,
      ...(repeat === 'WEEKLY' ? { weekday } : {}),
      timezone: zone,
    };
  };

  return (
    <section className="rounded-md border border-signal-dim bg-signal/5 px-4 py-3" aria-label="Save this automation">
      <div className="flex items-start gap-2">
        <Bookmark className="mt-0.5 h-4 w-4 shrink-0 text-signal" aria-hidden />
        <div className="min-w-0">
          <p className="text-sm text-text">Keep this as an automation?</p>
          {proposal.summary ? <p className="mt-0.5 text-xs text-text-dim">{proposal.summary}</p> : null}
          <p className="mt-0.5 text-xs text-text-faint">
            {proposal.nodeCount} step{proposal.nodeCount === 1 ? '' : 's'}. Unsaved, it is deleted in a week.
          </p>
        </div>
      </div>

      <label className="mt-3 block text-xs text-text-dim">
        Name
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          className="mt-1 w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text focus:border-signal focus:outline-none"
        />
      </label>

      <fieldset className="mt-3">
        <legend className="text-xs text-text-dim">Run it on its own</legend>
        <div className="mt-1 flex flex-wrap gap-1.5" role="radiogroup">
          {(
            [
              ['none', 'Only when I ask'],
              ['DAILY', 'Every day'],
              ['WEEKLY', 'Every week'],
              ['INTERVAL', 'Every few minutes'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={repeat === value}
              data-gesture-item
              onClick={() => setRepeat(value)}
              className={clsx(
                'rounded-md border px-2.5 py-1.5 text-xs',
                repeat === value ? 'border-signal bg-signal/10 text-signal' : 'border-line text-text-dim hover:border-line-bright',
              )}
            >
              {label}
            </button>
          ))}
        </div>

        {repeat === 'DAILY' || repeat === 'WEEKLY' ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-text-dim">
            {repeat === 'WEEKLY' ? (
              <select
                value={weekday}
                onChange={(event) => setWeekday(Number(event.target.value))}
                className="rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-text"
              >
                {WEEKDAYS.map((day, index) => (
                  <option key={day} value={index}>
                    {day}
                  </option>
                ))}
              </select>
            ) : null}
            at
            <input
              type="time"
              value={time}
              onChange={(event) => setTime(event.target.value)}
              className="rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-text"
            />
            <span className="text-text-faint">{zone}</span>
          </div>
        ) : repeat === 'INTERVAL' ? (
          <div className="mt-2 flex items-center gap-2 text-xs text-text-dim">
            every
            <input
              type="number"
              min={5}
              max={10080}
              value={every}
              onChange={(event) => setEvery(Math.max(5, Number(event.target.value) || 5))}
              className="w-20 rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-text"
            />
            minutes
          </div>
        ) : null}
      </fieldset>

      <div className="mt-3 flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => onAnswer(null)}>
          Discard
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={!name.trim()}
          onClick={() => onAnswer({ name: name.trim(), schedule: schedule() })}
        >
          {repeat === 'none' ? 'Save' : 'Save and schedule'}
        </Button>
      </div>
    </section>
  );
}
