import type { PrismaClient } from '@homelab/db';
import type { Redis } from '@homelab/queue';
import { ResourceLedger } from '@homelab/scheduler';
import { toolRegistry } from '@homelab/tool-registry';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { createLogger } from './logger.js';

/**
 * Recovering work a dead worker left behind.
 *
 * The previous version failed every RUNNING row on any worker start, which is
 * correct with one worker and wrong with two — a second worker booting would
 * kill the first one's live jobs. A job is now considered orphaned only when
 * its resource lease has expired, because a live worker heartbeats its lease
 * every 30 seconds (docs/queue.md).
 *
 * Liveness is read from the Redis ledger, which is where the heartbeat lands.
 * The `ResourceLease` row is a durable mirror, refreshed by the same heartbeat
 * but a beat behind it, and judging by the row alone is what once failed every
 * job that outlived one lease TTL — a 90-minute video render was declared
 * orphaned two minutes in, while still running.
 */

/**
 * How many attempts this tool allows, from its own manifest.
 *
 * A tool whose registration has since been removed cannot be retried into
 * anything — there is nothing to run — so it gets no budget and fails.
 */
function attemptBudgetOf(toolId: string): number {
  const tool = toolRegistry.get(toolId);
  return tool ? resolveToolManifest(tool).retry.attempts : 0;
}

export interface RecoveryResult {
  /** Orphans handed back to the scheduler for another attempt. */
  retriedJobs: number;
  /** Orphans that had no attempts left. */
  failedJobs: number;
  releasedLeases: number;
  settledRuns: number;
}

/** BullMQ states of an entry that has not been picked up yet. */
const WAITING_STATES = new Set(['waiting', 'prioritized', 'delayed']);

export async function recoverOrphanedJobs(
  prisma: PrismaClient,
  redis: Redis,
  /**
   * The execution queue, so a retried orphan's stale entry can be removed.
   *
   * Without it the retry is a race the queue wins. BullMQ keeps a completed
   * entry for an hour and Redis persists across a restart, so the leftover
   * entry from the crashed run is still there when the worker reconnects —
   * and it is picked up *immediately*, before the scheduler's first tick. The
   * job then runs having never been admitted: no lease, no resource
   * reservation and, for a pooled tool, no account. That is exactly how the
   * first retry of a Kaggle job failed with "no Kaggle account was available".
   *
   * Optional so a caller that only wants the sweep — a test — need not wire a
   * queue, but every production caller passes one.
   */
  queue?: { remove(jobId: string): Promise<unknown>; getJobState?(jobId: string): Promise<string> },
): Promise<RecoveryResult> {
  const logger = createLogger('recovery');
  const ledger = new ResourceLedger(redis);
  const now = new Date();

  const running = await prisma.job.findMany({
    where: { status: { in: ['RUNNING', 'RESERVED'] } },
    include: { lease: true },
  });

  const live = new Set((await ledger.leases()).map((lease) => lease.jobId));

  // A job admitted with no resources holds no lease, so while it waits in the
  // queue for a free worker slot it looks exactly like an abandoned one. With
  // every slot held by a long render (nova, 2026-10-03, WORKER_CONCURRENCY=2)
  // such jobs were reclaimed every sweep, re-admitted, and reclaimed again —
  // and never ran. One still waiting in the queue is in line, not orphaned.
  const inLine = new Set<string>();
  if (queue?.getJobState) {
    for (const job of running) {
      if (job.status !== 'RESERVED' || job.lease || live.has(job.id)) continue;
      const state = await queue.getJobState(job.id).catch(() => 'unknown');
      if (WAITING_STATES.has(state)) inLine.add(job.id);
    }
  }

  const orphaned = running.filter((job) => {
    // A live ledger entry is a worker that heartbeat within the TTL, whatever
    // the mirror says.
    if (live.has(job.id)) return false;
    if (inLine.has(job.id)) return false;
    // No lease at all means nothing is holding it — either it never got one or
    // the holder already released it and died before writing the outcome.
    if (!job.lease) return true;
    return job.lease.expiresAt <= now;
  });

  let releasedLeases = 0;
  for (const job of orphaned) {
    if (await ledger.release(job.id)) releasedLeases += 1;
  }

  let retried = 0;
  let failed = 0;

  if (orphaned.length > 0) {
    const reason = 'The worker running this job stopped without finishing it';
    await prisma.resourceLease.deleteMany({
      where: { jobId: { in: orphaned.map((job) => job.id) } },
    });

    /**
     * An orphan is retried, not failed.
     *
     * Losing a worker is the textbook transient failure — the work itself was
     * never shown to be wrong — and it is what the brief asks for: a worker
     * dies, the job becomes retryable, another worker picks it up. Failing it
     * outright made a deploy, a crash, or a `tsx watch` reload discard
     * in-flight work permanently, and for a Kaggle node that is up to ninety
     * minutes of GPU quota against a weekly allowance.
     *
     * It goes back to QUEUED rather than straight onto the queue, so the retry
     * is admitted through the scheduler like any other job and cannot jump
     * ahead of work that has been waiting.
     *
     * The retry budget still applies. A job that dies repeatedly is a job that
     * kills workers, and retrying it forever would take the lab down with it.
     */

    for (const job of orphaned) {
      const budget = attemptBudgetOf(job.toolId);
      /**
       * A reclaimed attempt was never spent on the work.
       *
       * The job was not shown to be wrong - a worker went away mid-run, the
       * same reasoning that makes an outage park without spending one (ADR
       * 0028). So the attempt is given back, and a deploy in the middle of a
       * long render no longer eats a third of a tool's budget.
       *
       * Bounded, because a job that kills every worker it touches must still
       * stop: the give-back is counted in `metadata.reclaims` and stops once
       * it has happened `budget` times, so such a job ends after `budget x 2`
       * starts rather than running for ever.
       */
      const metadata = (job.metadata ?? {}) as Record<string, unknown>;
      const reclaims = typeof metadata['reclaims'] === 'number' ? (metadata['reclaims'] as number) : 0;
      const giveBack = reclaims < budget && job.attempts > 0;
      const attempts = giveBack ? job.attempts - 1 : job.attempts;

      if (attempts < budget) {
        // Before the row says QUEUED, so there is no window in which a stale
        // entry and a queued row exist together.
        await queue?.remove(job.id).catch(() => undefined);

        await prisma.job.update({
          where: { id: job.id },
          data: {
            status: 'QUEUED',
            progress: 0,
            startedAt: null,
            attempts,
            metadata: { ...metadata, reclaims: giveBack ? reclaims + 1 : reclaims },
            blockedReason: `retrying after: ${reason}`,
            events: {
              create: {
                level: 'WARN',
                message:
                  `${reason} — retrying (attempt ${attempts + 1} of ${budget})` +
                  (giveBack ? '; the attempt was given back, because the work was never shown to be wrong' : '') +
                  // The tool saved where it had got to, so the retry picks
                  // that up rather than starting the generation again.
                  (job.checkpoint !== null ? '; work already handed to another system will be resumed, not re-run' : ''),
              },
            },
          },
        });
        if (job.nodeRunId) {
          await prisma.nodeRun.update({
            where: { id: job.nodeRunId },
            data: { status: 'QUEUED', error: null },
          });
        }
        retried += 1;
        continue;
      }

      await prisma.job.update({
        where: { id: job.id },
        data: {
          status: 'FAILED',
          error: reason,
          errorCode: 'TRANSIENT',
          finishedAt: now,
          blockedReason: null,
          events: {
            create: {
              level: 'ERROR',
              message: `${reason} — out of attempts after ${attempts}`,
            },
          },
        },
      });
      if (job.nodeRunId) {
        await prisma.nodeRun.update({
          where: { id: job.nodeRunId },
          data: { status: 'FAILED', error: reason, finishedAt: now },
        });
      }
      failed += 1;
    }

    logger.warn('Recovered orphaned jobs', { retried, failed });
  }

  // A lease row whose job already finished is dead weight in the durable
  // mirror; sweep it so /system's numbers match the ledger. A row for a job
  // that is still live is not stale, only lagging — deleting it would leave
  // the next sweep looking at a running job with no lease at all, which is the
  // very thing that reads as orphaned.
  const staleLeases = await prisma.resourceLease.deleteMany({
    where: {
      expiresAt: { lte: now },
      ...(live.size > 0 ? { jobId: { notIn: [...live] } } : {}),
    },
  });

  const settledRuns = await settleAbandonedRuns(prisma);

  return {
    retriedJobs: retried,
    failedJobs: failed,
    releasedLeases: releasedLeases + staleLeases.count,
    settledRuns,
  };
}

/**
 * A run whose nodes are all terminal but which is still marked RUNNING — the
 * worker died between the last node finishing and the advance that would have
 * settled the run. Left alone it would show as running forever.
 */
async function settleAbandonedRuns(prisma: PrismaClient): Promise<number> {
  const open = await prisma.workflowRun.findMany({
    where: { status: { in: ['QUEUED', 'RUNNING'] } },
    include: { nodeRuns: true },
  });

  let settled = 0;
  for (const run of open) {
    if (run.nodeRuns.length === 0) continue;

    const unsettled = run.nodeRuns.some(
      (node) => !['COMPLETED', 'FAILED', 'CANCELLED', 'SKIPPED'].includes(node.status),
    );
    if (unsettled) continue;

    const failed = run.nodeRuns.some((node) => node.status === 'FAILED');
    await prisma.workflowRun.update({
      where: { id: run.id },
      data: {
        status: failed ? 'FAILED' : 'COMPLETED',
        finishedAt: new Date(),
        error: failed ? (run.nodeRuns.find((n) => n.status === 'FAILED')?.error ?? null) : null,
      },
    });
    settled += 1;
  }

  return settled;
}
