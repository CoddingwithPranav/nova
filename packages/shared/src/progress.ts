import type { JobStatus } from './job.js';

/**
 * How much of a job is done — and, crucially, whether that is knowable.
 *
 * `Job.progress` is whatever the tool last volunteered through
 * `ctx.reportProgress`. Most tools cannot honestly compute a percentage: an
 * HTTP call, a model completion and a Kaggle notebook queued behind other
 * people's work are all "somewhere between started and finished". Rendering
 * that as a determinate bar reading 0% for four minutes and then 100% is worse
 * than showing nothing, because it looks like a stuck job rather than a
 * working one.
 *
 * So progress has two modes, and a tool that does not know says so by not
 * reporting. Nothing here invents a number.
 */
export type ProgressState =
  | { mode: 'determinate'; percentage: number }
  | { mode: 'indeterminate' };

export interface ProgressInput {
  status: JobStatus;
  progress: number;
  /** The scheduler's explanation while a job is still waiting. */
  blockedReason?: string | null;
  /** The message from the most recent progress report, when there was one. */
  message?: string | null;
}

export interface JobProgress {
  state: ProgressState;
  /** One line under the bar. Empty when there is nothing worth saying. */
  caption: string;
  /**
   * Whether this job is waiting to be tried again.
   *
   * A retry is not a distinct `JobStatus` — the worker sets the job back to
   * QUEUED with a `scheduledFor` in the future — so it is recognised from the
   * reason the scheduler recorded rather than from a column that does not
   * exist.
   */
  retrying: boolean;
}

const RETRY_PREFIX = 'retrying in';

export function progressStateFor(job: ProgressInput): JobProgress {
  const clamped = Math.min(100, Math.max(0, Math.round(job.progress)));
  const reason = job.blockedReason ?? '';
  const retrying = reason.toLowerCase().startsWith(RETRY_PREFIX);

  switch (job.status) {
    case 'COMPLETED':
      // The only place 100 is asserted rather than reported. A tool that
      // returned without reaching its own last milestone is still finished.
      return { state: { mode: 'determinate', percentage: 100 }, caption: '', retrying: false };

    case 'FAILED':
    case 'CANCELLED':
      // Frozen where it stopped, and shown without a percentage: "43%" on a
      // failed job reads as progress toward something that is not happening.
      return {
        state: { mode: 'determinate', percentage: clamped },
        caption: '',
        retrying: false,
      };

    case 'WAITING':
      // Waiting on a person, which has no percentage and no expected end. An
      // indeterminate bar would claim work is happening; nothing is, and that
      // is the correct state rather than a stall.
      return {
        state: { mode: 'determinate', percentage: 0 },
        caption: reason || 'Waiting for a reviewer',
        retrying: false,
      };

    case 'QUEUED':
    case 'RESERVED':
      if (retrying) return { state: { mode: 'indeterminate' }, caption: reason, retrying: true };
      return { state: { mode: 'determinate', percentage: 0 }, caption: reason, retrying: false };

    case 'RUNNING':
      // Zero while running means "started, and has told us nothing since" —
      // which is exactly what indeterminate is for.
      return {
        state: clamped === 0 ? { mode: 'indeterminate' } : { mode: 'determinate', percentage: clamped },
        caption: job.message ?? '',
        retrying: false,
      };

    default: {
      const exhaustive: never = job.status;
      return { state: { mode: 'indeterminate' }, caption: String(exhaustive), retrying: false };
    }
  }
}
