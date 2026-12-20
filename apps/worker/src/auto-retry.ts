import type { PrismaClient } from '@homelab/db';
import { FailureCode } from '@homelab/tool-sdk';
import { createLogger } from './logger.js';

/**
 * A run whose every failure was transient re-runs itself — every ten minutes,
 * up to `AUTO_RETRY_LIMIT` times (ADR 0034, amended 2026-10-03; it was once,
 * after two minutes, and an Antigravity account cooling down left a film
 * failed for good after its single re-run).
 *
 * Of the six failed runs on nova in a fortnight, one was a 524 from the
 * tunnel on a single node: transient, correctly classified, retried within
 * its attempts and then out of them — and the run sat FAILED until a person
 * pressed *Retry failed nodes*, hours later, for a fault that had already
 * cleared. That press is the whole of this module, moved earlier and done
 * once.
 *
 * Deliberately narrow. Only failures that were never the work's fault
 * qualify; a refusal, a bad input, a missing credential and an expired
 * approval never re-run themselves, because nothing about them will have
 * changed. It happens **once** per run, stamped on the run's own row, so a
 * genuinely broken workflow cannot loop.
 */

/** Codes that mean "nothing about the work was shown to be wrong". */
export const AUTO_RETRY_CODES: readonly string[] = [
  'TRANSIENT',
  FailureCode.UPSTREAM_DOWN,
  FailureCode.SIGNED_OUT,
  FailureCode.RATE_LIMITED,
];

/**
 * How long a re-run waits.
 *
 * Long enough that a gateway restart or a tunnel hiccup has finished, short
 * enough that a content run picks up while its intermediate files are still
 * in the Bin (ADR 0027 keeps a failed run's for a week, so this is easy).
 */
export const AUTO_RETRY_DELAY_MS = 10 * 60_000;

/**
 * How many times a run re-runs itself: twenty, ten minutes apart, is over
 * three hours of a cooldown, an outage or a stuck render outlasted (operator,
 * 2026-10-17: "at least 20 times for all automations"; it was six). A cap is
 * still what stops a genuinely broken workflow looping for ever.
 */
export const AUTO_RETRY_LIMIT = 20;

export interface AutoRetryDeps {
  prisma: PrismaClient;
  /**
   * Re-runs the failed nodes of a run — the API's own `retryFailed`, over the
   * internal route, rather than a second implementation of ADR 0022 here.
   */
  retryRun(runId: string): Promise<unknown>;
  /** One Discord line per re-run, when alerts are configured. */
  announce?: (message: string) => Promise<void>;
  now?: () => number;
}

/**
 * Whether every failed node of a run failed for a reason that may have
 * cleared on its own.
 *
 * A TIMEOUT counts only where the tool declares a repeat safe: a media
 * generation that timed out may have spent the quota already.
 */
export function createAutoRetry({ prisma, retryRun, announce, now = Date.now }: AutoRetryDeps) {
  const logger = createLogger('auto-retry');

  return {
    /**
     * Re-runs every run whose delay has elapsed. Called on the leader's tick,
     * so the wait survives a worker restart — a `setTimeout` would not, and
     * the fault it is waiting out is often the restart itself.
     */
    async tick(): Promise<number> {
      const due = await prisma.workflowRun.findMany({
        where: { status: 'FAILED', autoRetryAt: { not: null, lte: new Date(now()) } },
        select: { id: true, workflowId: true },
        take: 10,
      });

      let started = 0;
      for (const run of due) {
        // Cleared first, and only from a row that still holds it: a second
        // leader racing this one must not re-run the same run twice.
        const claimed = await prisma.workflowRun.updateMany({
          where: { id: run.id, autoRetryAt: { not: null } },
          data: { autoRetryAt: null },
        });
        if (claimed.count === 0) continue;

        try {
          await retryRun(run.id);
          started += 1;
          logger.info('Re-ran a run whose failures were all transient', { workflowRunId: run.id });
          await announce?.(`Re-running the failed nodes of run ${run.id} — every failure was transient.`);
        } catch (error) {
          // The stamp is gone either way: a re-run that the API refuses
          // (the operator already retried it, a node is in flight) is not
          // worth trying for ever.
          logger.warn('Could not re-run a transiently-failed run', {
            workflowRunId: run.id,
            error: String(error),
          });
        }
      }
      return started;
    },
  };
}
