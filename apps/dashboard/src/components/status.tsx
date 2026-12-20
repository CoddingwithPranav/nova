import clsx from 'clsx';
import { progressStateFor, type JobStatus, type ProgressInput } from '@homelab/shared';

/**
 * One colour per job state, applied identically wherever a state appears — in
 * the table, on the detail page, and in the overview counts. The state
 * vocabulary is the structure of this product, so it is never restyled
 * per-context.
 */
export const STATE_STYLES: Record<JobStatus, { dot: string; text: string; label: string }> = {
  QUEUED: { dot: 'bg-state-queued', text: 'text-state-queued', label: 'Queued' },
  // Resources are claimed but the worker has not picked it up yet. Shown in
  // the queued colour on purpose: from the operator's side it is still waiting.
  RESERVED: { dot: 'bg-state-queued', text: 'text-state-queued', label: 'Reserved' },
  RUNNING: { dot: 'bg-state-running', text: 'text-state-running', label: 'Running' },
  // Its own colour, not the queued one: "waiting for a person" is a queue an
  // operator can act on, while "queued" is one they can only wait out. The
  // approval state already uses `waiting` throughout the run view.
  WAITING: { dot: 'bg-state-waiting', text: 'text-state-waiting', label: 'Waiting for review' },
  COMPLETED: { dot: 'bg-state-completed', text: 'text-state-completed', label: 'Completed' },
  FAILED: { dot: 'bg-state-failed', text: 'text-state-failed', label: 'Failed' },
  CANCELLED: { dot: 'bg-state-cancelled', text: 'text-state-cancelled', label: 'Cancelled' },
};

export function StatusDot({ status, className }: { status: JobStatus; className?: string }) {
  const style = STATE_STYLES[status];
  return (
    <span
      aria-hidden
      className={clsx(
        'inline-block size-2 rounded-full',
        style.dot,
        status === 'RUNNING' && 'pulse',
        className,
      )}
    />
  );
}

export function StatusBadge({ status }: { status: JobStatus }) {
  const style = STATE_STYLES[status];
  return (
    <span className={clsx('inline-flex h-7 items-center gap-1.5 rounded-full border border-current/25 bg-current/8 px-2.5 text-xs font-medium whitespace-nowrap', style.text)}>
      <StatusDot status={status} />
      {style.label}
    </span>
  );
}

/**
 * A job's progress, honestly.
 *
 * Takes the job rather than a number, because whether a percentage means
 * anything is a property of the job's state and not of the caller — see
 * `progressStateFor`. A running job that has reported nothing gets a moving
 * indeterminate bar and no figure; a failed one keeps where it stopped and
 * loses the figure, because "43%" beside "Failed" reads as progress toward
 * something that is not happening.
 */
export function ProgressBar({ job, className }: { job: ProgressInput; className?: string }) {
  const style = STATE_STYLES[job.status];
  const { state, caption, retrying } = progressStateFor(job);
  const determinate = state.mode === 'determinate';

  return (
    <div className={clsx('flex flex-col gap-0.5', className)}>
      <div className="flex items-center gap-2">
        <div
          className="h-1.5 w-full overflow-hidden rounded-full bg-text/10"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          {...(determinate ? { 'aria-valuenow': state.percentage } : {})}
          aria-label={determinate ? `${state.percentage}% complete` : 'Working'}
        >
          {determinate ? (
            <div
              className={clsx('h-full rounded-full transition-[width] duration-500 ease-out', style.dot)}
              style={{ width: `${state.percentage}%` }}
            />
          ) : (
            // A third of the track, sliding: it says "working, duration
            // unknown" without claiming a position.
            <div className={clsx('h-full w-1/3 rounded-full progress-indeterminate', style.dot)} />
          )}
        </div>
        <span className="tabular w-9 shrink-0 text-right text-[11px] text-text-dim">
          {determinate && job.status !== 'FAILED' && job.status !== 'CANCELLED'
            ? `${state.percentage}%`
            : ''}
        </span>
      </div>
      {caption ? (
        <span
          className={clsx(
            'truncate text-[11px]',
            retrying ? 'text-state-cancelled' : 'text-text-faint',
          )}
          title={caption}
        >
          {caption}
        </span>
      ) : null}
    </div>
  );
}
