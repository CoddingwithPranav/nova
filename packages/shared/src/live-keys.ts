import type { PlatformEvent } from './events.js';

/**
 * Which query keys a burst of platform events invalidates.
 *
 * Events arrive in bursts — a job completing while a workflow advances emits
 * several within a few milliseconds — so the dashboard coalesces them behind a
 * short timer rather than refetching per frame. The subtlety is what
 * "coalesce" has to mean: the **union** of what every event in the window
 * asked for, not whichever one happened to arrive last.
 *
 * It was the latter, and the consequence was specific. During a workflow run
 * `workflow.node` events fire continuously, so a `job.status: COMPLETED` —
 * the event that invalidates `artifacts` — was dropped whenever a workflow
 * event landed within the same window. A file produced by a workflow node
 * therefore often never appeared on the Files page until the operator
 * refreshed the browser, which is exactly what the live updates exist to
 * avoid.
 *
 * Pure, and here rather than in the dashboard, for the same reason
 * `progressStateFor` is: it is a rule worth a test, and the dashboard has
 * nowhere to put one.
 */
export function keysToInvalidate(
  types: Iterable<PlatformEvent['type']>,
): string[] {
  const keys = new Set<string>();

  for (const type of types) {
    switch (type) {
      case 'tool.health':
        keys.add('tools');
        break;

      case 'account.status':
        // Every account surface reads under `gateway` (status, roster, checks).
        keys.add('gateway');
        keys.add('flow-capacity');
        break;

      case 'resource.changed':
        keys.add('resources');
        break;

      case 'workflow.run':
      case 'workflow.node':
        keys.add('run');
        keys.add('runs');
        keys.add('workflows');
        break;

      case 'job.status':
      case 'job.progress':
        keys.add('jobs');
        // The single-job detail view — the Job page and the node test panel —
        // is keyed singular (`['job', id]`), not a prefix of `jobs`. Missing
        // this meant a job's own page never picked up `output`: the SSE
        // handler patches `status` into that cache entry directly, which is
        // enough to make the terminal-status poll stop before the follow-up
        // fetch that would have brought the real payload in.
        keys.add('job');
        keys.add('job-stats');
        // A finished job is the only way a new artifact appears, so this is
        // what puts a generated file on the Files page.
        keys.add('artifacts');
        keys.add('resources');
        // A node run is a job: its own detail view has to follow too.
        keys.add('run');
        // Which accounts are busy changes as jobs start and finish.
        keys.add('workers');
        // A finished research job is how new ideas reach the Overview page.
        keys.add('ideas');
        break;
    }
  }

  return [...keys];
}
