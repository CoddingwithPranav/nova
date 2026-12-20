import type { PrismaClient } from '@homelab/db';
import type { Queue, WorkflowPayload } from '@homelab/queue';
import { nextOccurrence, resolveLabSettings, resumeFrom, type ScheduleRule } from '@homelab/shared';
import { createLogger } from './logger.js';

/**
 * Fires workflows whose schedule is due.
 *
 * Lives in the worker, inside the admission loop's leader election, rather than
 * behind `@nestjs/schedule` in the API. The API has no leader election and may
 * run more than one instance, so an `@Interval` there fires in every replica —
 * which is fine for the idempotent sweeps that already use it and is exactly
 * the double-fire bug for starting a workflow run.
 *
 * **Correctness does not depend on the leader lock.** A paused process can
 * overrun its lease, so the claim is a compare-and-swap in Postgres: the
 * `nextRunAt` equality in the WHERE clause means two dispatchers racing on one
 * row both compute the same due time and exactly one UPDATE matches. The lock
 * only stops them doing redundant work.
 */

/** How many due schedules one pass will start. */
const SCAN_LIMIT = 50;

export interface ScheduleDispatcherDeps {
  prisma: PrismaClient;
  workflowQueue: Queue<WorkflowPayload>;
}

export interface ScheduleDispatcher {
  /** One pass. Returns how many runs it started. Exposed for tests. */
  tick(now?: Date): Promise<number>;
}

export function createScheduleDispatcher({
  prisma,
  workflowQueue,
}: ScheduleDispatcherDeps): ScheduleDispatcher {
  const logger = createLogger('schedules');
  // `SCHEDULES_ENABLED=false` keeps a development worker from firing the
  // schedules a copied database carries — overdue ones would start at once.
  const on = process.env['SCHEDULES_ENABLED'] !== 'false';

  async function tick(now = new Date()): Promise<number> {
    if (!on) return 0;

    // The lab-wide "Stop all automations" switch. Checked before reading due
    // schedules, and without touching `nextRunAt`, so a paused run of this
    // dispatcher still finds the same schedules due once it is resumed.
    const automation = resolveLabSettings(
      await prisma.labSetting.findMany({ where: { key: 'automation' } }).catch(() => []),
    ).automation;
    if (!automation.enabled) return 0;

    const due = await prisma.workflowSchedule.findMany({
      where: { enabled: true, nextRunAt: { not: null, lte: now } },
      orderBy: { nextRunAt: 'asc' },
      take: SCAN_LIMIT,
    });

    let started = 0;
    for (const schedule of due) {
      if (await fire(schedule, now)) started += 1;
    }
    return started;
  }

  async function fire(
    schedule: Awaited<ReturnType<typeof prisma.workflowSchedule.findMany>>[number],
    now: Date,
  ): Promise<boolean> {
    const rule: ScheduleRule = {
      kind: schedule.kind,
      runAt: schedule.runAt,
      intervalMinutes: schedule.intervalMinutes,
      hour: schedule.hour,
      minute: schedule.minute,
      weekday: schedule.weekday,
      cronExpression: schedule.cronExpression,
      skipWeekdays: schedule.skipWeekdays,
      rotationIndex: schedule.rotationIndex,
      rotationSize: schedule.rotationSize,
      timezone: schedule.timezone,
    };

    const dueAt = schedule.nextRunAt!;
    // A window missed during downtime rejoins from now by default, rather than
    // replaying every occurrence since — an hourly schedule that was down for
    // a week would otherwise fire 168 times in a row.
    const following = resumeFrom(rule, dueAt, now, schedule.catchUp);

    // The claim. Zero rows updated means another dispatcher took this firing,
    // which is an ordinary outcome and not an error.
    const claimed = await prisma.workflowSchedule.updateMany({
      where: { id: schedule.id, enabled: true, nextRunAt: dueAt },
      data: {
        lastRunAt: now,
        nextRunAt: following,
        // A ONCE schedule with nothing following is spent. Disabling it as well
        // as nulling nextRunAt means the UI can say why it stopped.
        ...(following ? {} : { enabled: false }),
        lastError: null,
      },
    });
    if (claimed.count === 0) return false;

    try {
      const run = await startRun(schedule, dueAt, now);
      await prisma.workflowSchedule.update({
        where: { id: schedule.id },
        data: { lastRunId: run },
      });

      logger.info('Schedule fired', {
        scheduleId: schedule.id,
        workflowId: schedule.workflowId,
        workflowRunId: run,
        dueAt: dueAt.toISOString(),
        nextRunAt: following?.toISOString() ?? null,
      });
      return true;
    } catch (error) {
      // `nextRunAt` has already moved on, deliberately. A schedule that skips
      // one occurrence and records why is far better than one that retries a
      // broken workflow every ten seconds forever.
      const message = error instanceof Error ? error.message : String(error);
      await prisma.workflowSchedule
        .update({ where: { id: schedule.id }, data: { lastError: message.slice(0, 500) } })
        .catch(() => undefined);

      logger.error('Schedule could not start its workflow', {
        scheduleId: schedule.id,
        error: message,
      });
      return false;
    }
  }

  /**
   * Creates the run and its PENDING node rows, then asks the orchestrator to
   * advance it — the same path `POST /workflows/:id/run` takes. A schedule is
   * a different way of *starting* a run, never a different way of running one.
   */
  async function startRun(
    schedule: { id: string; workflowId: string; name: string; nodeId: string | null; timezone: string; priority: number; payload: unknown },
    dueAt: Date,
    firedAt: Date,
  ): Promise<string> {
    const workflow = await prisma.workflow.findUnique({
      where: { id: schedule.workflowId },
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!workflow) throw new Error('The workflow no longer exists');

    const version = workflow.versions[0];
    if (!version) throw new Error('The workflow has no saved version');

    const graph = version.graph as { nodes?: Array<{ id: string; toolId: string }> };
    const nodes = graph.nodes ?? [];

    const triggerPayload = {
      firedAt: firedAt.toISOString(),
      // Distinct from firedAt: a report that says "as of 09:00" needs the time
      // it was due, not the moment the queue got round to it.
      scheduledFor: dueAt.toISOString(),
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      timezone: schedule.timezone,
      ...(schedule.payload && typeof schedule.payload === 'object' ? schedule.payload : {}),
    };

    const run = await prisma.workflowRun.create({
      data: {
        workflowId: workflow.id,
        workflowVersionId: version.id,
        status: 'QUEUED',
        trigger: 'SCHEDULE',
        triggerPayload,
        priority: schedule.priority,
        ...(workflow.userId ? { userId: workflow.userId } : {}),
        nodeRuns: {
          create: nodes.map((node) => ({
            nodeId: node.id,
            toolId: node.toolId,
            status: 'PENDING' as const,
          })),
        },
      },
    });

    await workflowQueue.add('advance', { workflowRunId: run.id });
    return run.id;
  }

  return { tick };
}

/**
 * The first `nextRunAt` for a newly created or edited schedule.
 *
 * Computed at write time rather than on the first tick, so the UI can show the
 * next run immediately instead of "unknown" until the dispatcher notices.
 */
export function initialNextRunAt(rule: ScheduleRule, now = new Date()): Date | null {
  return nextOccurrence(rule, now);
}
