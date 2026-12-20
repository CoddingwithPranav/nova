import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPrismaClient, type PrismaClient } from '@homelab/db';
import { createScheduleDispatcher, initialNextRunAt } from './schedule-dispatcher.js';

/**
 * Against a real Postgres, on purpose.
 *
 * The property being tested is a compare-and-swap — two dispatchers racing on
 * one row, exactly one winning. A fake store would prove nothing about that,
 * because the guarantee comes from the database's own concurrency semantics
 * rather than from this code. Gated on DATABASE_URL so `pnpm turbo test` stays
 * green without Docker, the same way the Redis and MinIO suites are.
 */
const hasDatabase = Boolean(process.env['DATABASE_URL']);
const describeDb = hasDatabase ? describe : describe.skip;

let prisma: PrismaClient;
const created = { workflows: [] as string[] };

/** A queue that records what was asked for, so nothing is actually enqueued. */
function fakeQueue() {
  const added: Array<{ name: string; payload: unknown }> = [];
  return {
    added,
    queue: {
      add: vi.fn(async (name: string, payload: unknown) => {
        added.push({ name, payload });
        return {} as never;
      }),
    },
  };
}

async function makeWorkflow(): Promise<string> {
  const workflow = await prisma.workflow.create({
    data: {
      name: `dispatcher-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      currentVersion: 1,
      versions: {
        create: {
          version: 1,
          graph: {
            version: 1,
            nodes: [{ id: 'n1', toolId: 'echo', position: { x: 0, y: 0 }, inputs: {} }],
            edges: [],
          },
        },
      },
    },
  });
  created.workflows.push(workflow.id);
  return workflow.id;
}

beforeAll(async () => {
  if (!hasDatabase) return;
  prisma = createPrismaClient();
  await prisma.$connect();
});

afterEach(async () => {
  if (!hasDatabase) return;
  // Cascades to schedules, runs and node runs.
  if (created.workflows.length > 0) {
    await prisma.workflow.deleteMany({ where: { id: { in: created.workflows } } });
    created.workflows.length = 0;
  }
  await prisma.labSetting.deleteMany({ where: { key: 'automation' } });
});

afterAll(async () => {
  if (hasDatabase) await prisma.$disconnect();
});

describeDb('the schedule dispatcher (requires DATABASE_URL)', () => {
  it('starts a run for a schedule that is due', async () => {
    const workflowId = await makeWorkflow();
    const due = new Date(Date.now() - 60_000);

    await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'Every 15 minutes',
        kind: 'INTERVAL',
        intervalMinutes: 15,
        timezone: 'UTC',
        nextRunAt: due,
      },
    });

    const { queue, added } = fakeQueue();
    const dispatcher = createScheduleDispatcher({ prisma, workflowQueue: queue as never });

    expect(await dispatcher.tick()).toBe(1);

    const runs = await prisma.workflowRun.findMany({ where: { workflowId } });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.trigger).toBe('SCHEDULE');
    // The orchestrator is asked to advance, exactly as a manual run does.
    expect(added).toHaveLength(1);
    expect(added[0]?.name).toBe('advance');
  });

  it('leaves a schedule that is not due yet alone', async () => {
    const workflowId = await makeWorkflow();
    await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'Later',
        kind: 'INTERVAL',
        intervalMinutes: 15,
        timezone: 'UTC',
        nextRunAt: new Date(Date.now() + 3_600_000),
      },
    });

    const { queue } = fakeQueue();
    expect(
      await createScheduleDispatcher({ prisma, workflowQueue: queue as never }).tick(),
    ).toBe(0);
    expect(await prisma.workflowRun.count({ where: { workflowId } })).toBe(0);
  });

  it('does not fire, and does not advance nextRunAt, while automations are stopped', async () => {
    const workflowId = await makeWorkflow();
    const due = new Date(Date.now() - 60_000);
    const schedule = await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'Held',
        kind: 'INTERVAL',
        intervalMinutes: 15,
        timezone: 'UTC',
        nextRunAt: due,
      },
    });
    await prisma.labSetting.create({ data: { key: 'automation', value: { enabled: false } } });

    const { queue } = fakeQueue();
    expect(
      await createScheduleDispatcher({ prisma, workflowQueue: queue as never }).tick(),
    ).toBe(0);
    expect(await prisma.workflowRun.count({ where: { workflowId } })).toBe(0);

    const after = await prisma.workflowSchedule.findUnique({ where: { id: schedule.id } });
    // Still due, not skipped ahead — resuming must still fire it.
    expect(after?.nextRunAt?.getTime()).toBe(due.getTime());
  });

  it('ignores a disabled schedule', async () => {
    const workflowId = await makeWorkflow();
    await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'Paused',
        kind: 'INTERVAL',
        intervalMinutes: 15,
        timezone: 'UTC',
        enabled: false,
        nextRunAt: new Date(Date.now() - 60_000),
      },
    });

    const { queue } = fakeQueue();
    expect(
      await createScheduleDispatcher({ prisma, workflowQueue: queue as never }).tick(),
    ).toBe(0);
  });

  it('fires exactly once when two dispatchers race', async () => {
    // The property the whole design rests on. The leader lock reduces
    // contention; it is *not* what makes this correct, because a paused
    // process can overrun its lease. The compare-and-swap is.
    const workflowId = await makeWorkflow();
    await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'Contended',
        kind: 'INTERVAL',
        intervalMinutes: 15,
        timezone: 'UTC',
        nextRunAt: new Date(Date.now() - 60_000),
      },
    });

    const a = fakeQueue();
    const b = fakeQueue();
    const results = await Promise.all([
      createScheduleDispatcher({ prisma, workflowQueue: a.queue as never }).tick(),
      createScheduleDispatcher({ prisma, workflowQueue: b.queue as never }).tick(),
    ]);

    expect(results[0]! + results[1]!).toBe(1);
    expect(await prisma.workflowRun.count({ where: { workflowId } })).toBe(1);
  });

  it('fires once even across many concurrent dispatchers', async () => {
    const workflowId = await makeWorkflow();
    await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'Very contended',
        kind: 'INTERVAL',
        intervalMinutes: 15,
        timezone: 'UTC',
        nextRunAt: new Date(Date.now() - 60_000),
      },
    });

    const dispatchers = Array.from({ length: 8 }, () =>
      createScheduleDispatcher({ prisma, workflowQueue: fakeQueue().queue as never }),
    );
    const results = await Promise.all(dispatchers.map((one) => one.tick()));

    expect(results.reduce((total, one) => total + one, 0)).toBe(1);
    expect(await prisma.workflowRun.count({ where: { workflowId } })).toBe(1);
  });

  it('advances nextRunAt so the same firing is not repeated', async () => {
    const workflowId = await makeWorkflow();
    const due = new Date(Date.now() - 60_000);
    const schedule = await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'Hourly',
        kind: 'INTERVAL',
        intervalMinutes: 60,
        timezone: 'UTC',
        nextRunAt: due,
      },
    });

    const { queue } = fakeQueue();
    const dispatcher = createScheduleDispatcher({ prisma, workflowQueue: queue as never });

    await dispatcher.tick();
    // A second pass immediately afterwards must find nothing.
    expect(await dispatcher.tick()).toBe(0);

    const after = await prisma.workflowSchedule.findUnique({ where: { id: schedule.id } });
    expect(after?.nextRunAt!.getTime()).toBeGreaterThan(due.getTime());
    expect(after?.lastRunAt).not.toBeNull();
    expect(after?.lastRunId).not.toBeNull();
  });

  it('rejoins from now after downtime instead of replaying every missed hour', async () => {
    // A week of downtime on an hourly schedule would otherwise fire 168 runs.
    const workflowId = await makeWorkflow();
    const longAgo = new Date(Date.now() - 7 * 24 * 3_600_000);
    const schedule = await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'Missed a week',
        kind: 'INTERVAL',
        intervalMinutes: 60,
        timezone: 'UTC',
        catchUp: false,
        nextRunAt: longAgo,
      },
    });

    const { queue } = fakeQueue();
    const dispatcher = createScheduleDispatcher({ prisma, workflowQueue: queue as never });

    expect(await dispatcher.tick()).toBe(1);
    expect(await dispatcher.tick()).toBe(0);
    expect(await prisma.workflowRun.count({ where: { workflowId } })).toBe(1);

    const after = await prisma.workflowSchedule.findUnique({ where: { id: schedule.id } });
    // Roughly an hour from now, not an hour after the stale due time.
    expect(after!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('spends a one-time schedule and disables it', async () => {
    const workflowId = await makeWorkflow();
    const schedule = await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'One shot',
        kind: 'ONCE',
        runAt: new Date(Date.now() - 60_000),
        timezone: 'UTC',
        nextRunAt: new Date(Date.now() - 60_000),
      },
    });

    const { queue } = fakeQueue();
    const dispatcher = createScheduleDispatcher({ prisma, workflowQueue: queue as never });

    expect(await dispatcher.tick()).toBe(1);
    expect(await dispatcher.tick()).toBe(0);

    const after = await prisma.workflowSchedule.findUnique({ where: { id: schedule.id } });
    // Both, so the UI can say why it stopped rather than showing it as active
    // with no next run.
    expect(after?.nextRunAt).toBeNull();
    expect(after?.enabled).toBe(false);
  });

  it('passes the firing metadata to the trigger node', async () => {
    const workflowId = await makeWorkflow();
    const due = new Date(Date.now() - 60_000);
    await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'Morning report',
        kind: 'DAILY',
        hour: 9,
        minute: 0,
        timezone: 'Asia/Kolkata',
        nextRunAt: due,
      },
    });

    const { queue } = fakeQueue();
    await createScheduleDispatcher({ prisma, workflowQueue: queue as never }).tick();

    const run = await prisma.workflowRun.findFirst({ where: { workflowId } });
    expect(run?.triggerPayload).toMatchObject({
      scheduleName: 'Morning report',
      timezone: 'Asia/Kolkata',
      // The due time, distinct from when it actually fired.
      scheduledFor: due.toISOString(),
    });
  });

  it('records why a firing failed and still moves on', async () => {
    // A schedule pointed at a workflow with no version cannot start. It must
    // skip that occurrence and say so, not retry every ten seconds forever.
    const workflow = await prisma.workflow.create({
      data: { name: `no-version-${Date.now()}`, currentVersion: 1 },
    });
    created.workflows.push(workflow.id);

    const schedule = await prisma.workflowSchedule.create({
      data: {
        workflowId: workflow.id,
        name: 'Broken',
        kind: 'INTERVAL',
        intervalMinutes: 60,
        timezone: 'UTC',
        nextRunAt: new Date(Date.now() - 60_000),
      },
    });

    const { queue } = fakeQueue();
    const dispatcher = createScheduleDispatcher({ prisma, workflowQueue: queue as never });

    expect(await dispatcher.tick()).toBe(0);

    const after = await prisma.workflowSchedule.findUnique({ where: { id: schedule.id } });
    expect(after?.lastError).toMatch(/no saved version/);
    // Moved on rather than stuck: the next tick will not retry immediately.
    expect(after?.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('survives a restart, because the schedule is a row and not a timer', async () => {
    // The reason schedules are not BullMQ repeatables: this row is still here
    // after the process that created it is gone.
    const workflowId = await makeWorkflow();
    const schedule = await prisma.workflowSchedule.create({
      data: {
        workflowId,
        name: 'Persistent',
        kind: 'DAILY',
        hour: 9,
        minute: 0,
        timezone: 'UTC',
        nextRunAt: new Date(Date.now() - 60_000),
      },
    });

    // A completely separate client, as a new process would have.
    const reconnected = createPrismaClient();
    await reconnected.$connect();
    try {
      const { queue } = fakeQueue();
      const fresh = createScheduleDispatcher({
        prisma: reconnected,
        workflowQueue: queue as never,
      });

      expect(await fresh.tick()).toBe(1);
      const after = await reconnected.workflowSchedule.findUnique({ where: { id: schedule.id } });
      expect(after?.lastRunAt).not.toBeNull();
    } finally {
      await reconnected.$disconnect();
    }
  });
});

describe('initialNextRunAt', () => {
  it('computes a first firing at write time, so the UI never shows "unknown"', () => {
    const next = initialNextRunAt(
      { kind: 'DAILY', hour: 9, minute: 0, timezone: 'UTC' },
      new Date('2026-08-27T10:00:00Z'),
    );
    expect(next).toEqual(new Date('2026-08-28T09:00:00Z'));
  });

  it('is null for a one-shot already in the past', () => {
    expect(
      initialNextRunAt(
        { kind: 'ONCE', runAt: new Date('2026-01-01T00:00:00Z'), timezone: 'UTC' },
        new Date('2026-08-27T10:00:00Z'),
      ),
    ).toBeNull();
  });
});
