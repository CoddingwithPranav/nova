'use client';

import { Clock, PauseCircle } from 'lucide-react';
import { formatCountdown } from '@/lib/format';

/**
 * The clock a scheduled workflow wears in the list.
 *
 * Spec §13's requirement is that the state is obvious *without opening the
 * workflow*, so this carries three facts at a glance: that it is scheduled,
 * whether it is running or paused, and when it next fires.
 */
export function ScheduleBadge({
  schedule,
  className = '',
}: {
  schedule: { count: number; enabled: boolean; nextRunAt: string | null } | null;
  className?: string;
}) {
  if (!schedule) return null;

  if (!schedule.enabled) {
    return (
      <span
        className={`inline-flex items-center gap-1 text-[11px] text-text-faint ${className}`}
        title={`${schedule.count} schedule(s), all paused`}
      >
        <PauseCircle className="size-3" />
        Paused
      </span>
    );
  }

  return (
    <span
      className={`inline-flex items-center gap-1 text-[11px] text-signal ${className}`}
      title={
        schedule.nextRunAt
          ? `Next run ${new Date(schedule.nextRunAt).toLocaleString()}`
          : 'Scheduled'
      }
    >
      <Clock className="size-3" />
      {schedule.nextRunAt ? formatCountdown(schedule.nextRunAt) : 'Scheduled'}
      {schedule.count > 1 ? ` · ${schedule.count}` : ''}
    </span>
  );
}
