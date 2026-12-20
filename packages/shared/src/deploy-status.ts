import { z } from 'zod';

/**
 * A deploy in progress, as the dashboard shows it (operator, 2026-10-03:
 * "when a deployment is going on, show it in the top bar instead of GPU
 * usage").
 *
 * The deploy runs on the host under systemd, where the lab cannot see it, and
 * it restarts the API and the worker partway through — so `deploy.sh` writes
 * its progress to the `deploy` row of `lab_setting` in Postgres, which stays up
 * through every deploy, and the API only reads the row back. A stopped
 * gateway, a slow build and a restarting API all have one explanation on
 * screen instead of three alarming ones.
 */
export const DEPLOY_STATUS_KEY = 'deploy';

export const deployStatusSchema = z.object({
  state: z.enum(['running', 'succeeded', 'failed']),
  /** What it is doing now: "Pulling", "Building api", "Starting", "Checking". */
  step: z.string().max(200),
  /** The services being deployed; empty for a full deploy. */
  services: z.array(z.string()).default([]),
  /** Short commit hashes, before and after the pull. */
  from: z.string().nullable().default(null),
  to: z.string().nullable().default(null),
  startedAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable().default(null),
});
export type DeployStatus = z.infer<typeof deployStatusSchema>;

/** How long a finished deploy's result stays in the rail. */
export const DEPLOY_RESULT_SHOWN_MS = 2 * 60_000;
/**
 * A deploy that has said nothing for this long is not running, whatever its
 * row says: the host rebooted, or the unit was killed before it could write
 * its end. The rail goes back to its gauges rather than spin for ever.
 */
export const DEPLOY_STALE_MS = 90 * 60_000;

/** The status to show in the rail now, or null for the usual gauges. */
export function deployToShow(raw: unknown, now: number): DeployStatus | null {
  const parsed = deployStatusSchema.safeParse(raw);
  if (!parsed.success) return null;
  const status = parsed.data;
  if (status.state === 'running') return now - Date.parse(status.updatedAt) < DEPLOY_STALE_MS ? status : null;
  const ended = Date.parse(status.finishedAt ?? status.updatedAt);
  return now - ended < DEPLOY_RESULT_SHOWN_MS ? status : null;
}

/** "4m 12s" since the deploy began. */
export function deployElapsed(status: Pick<DeployStatus, 'startedAt' | 'finishedAt'>, now: number): string {
  const end = status.finishedAt ? Date.parse(status.finishedAt) : now;
  const seconds = Math.max(0, Math.round((end - Date.parse(status.startedAt)) / 1000));
  const m = Math.floor(seconds / 60);
  return m > 0 ? `${m}m ${String(seconds % 60).padStart(2, '0')}s` : `${seconds}s`;
}
