import { describe, expect, it } from 'vitest';
import { createOrchestrator, isSinkGate, startAfter } from './orchestrator.js';

describe('startAfter', () => {
  const now = new Date('2026-09-13T12:00:00Z');

  it('admits at once when the node asks for no delay', () => {
    expect(startAfter({}, now)).toBeNull();
    expect(startAfter({ startDelayMinutes: 0 }, now)).toBeNull();
  });

  it('holds the Job with scheduledFor, so it waits in the queue and not on a worker', () => {
    // Nothing sleeps: admission skips a Job whose `scheduledFor` is in the
    // future, so the hold costs no slot and no reservation (ADR 0016).
    expect(startAfter({ startDelayMinutes: 45 }, now)?.toISOString()).toBe('2026-09-13T12:45:00.000Z');
  });

  it('ignores a delay on a social publisher — Settings → Publishing decides its timing', () => {
    const publisher = (toolId: string) => toolId === 'facebook.publish';
    expect(startAfter({ toolId: 'facebook.publish', startDelayMinutes: 120 }, now, publisher)).toBeNull();
    expect(startAfter({ toolId: 'ffmpeg', startDelayMinutes: 5 }, now, publisher)?.toISOString()).toBe('2026-09-13T12:05:00.000Z');
  });

  it('knows the registry\'s publishers by default', () => {
    expect(startAfter({ toolId: 'youtube.publish', startDelayMinutes: 30 }, now)).toBeNull();
  });
});

describe('isSinkGate', () => {
  const graph = { edges: [{ id: 'e1', source: 'approve', target: 'render', when: ['APPROVED'] }] } as never;

  it('is a gate with nothing after it — the phone review that ends a run', () => {
    expect(isSinkGate(graph, 'review')).toBe(true);
  });

  it('is not a gate whose decision routes the graph', () => {
    expect(isSinkGate(graph, 'approve')).toBe(false);
  });
});

/** Just enough of Prisma for the scheduled-run limit. */
function fakeLab(runs: Array<{ id: string; status: string; trigger: string; priority?: number; createdAt?: Date }>, limit?: number) {
  const workflowRun = {
    count: async ({ where }: { where: { status: string; trigger: string } }) =>
      runs.filter((run) => run.status === where.status && run.trigger === where.trigger).length,
    update: async ({ where, data }: { where: { id: string }; data: { status: string } }) => {
      const run = runs.find((entry) => entry.id === where.id)!;
      run.status = data.status;
      return run;
    },
    findMany: async ({ where, take }: { where: { status: string; trigger: string }; take: number }) =>
      runs
        .filter((run) => run.status === where.status && run.trigger === where.trigger)
        .sort((a, b) => (a.priority ?? 5) - (b.priority ?? 5) || (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0))
        .slice(0, take),
  };
  const prisma = {
    labSetting: { findUnique: async () => (limit === undefined ? null : { key: 'generation', value: { scheduledRuns: limit } }) },
    workflowRun,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ $executeRaw: async () => 0, workflowRun }),
  };
  const advanced: string[] = [];
  const workflowQueue = { add: async (_: string, data: { workflowRunId: string }) => void advanced.push(data.workflowRunId) };
  const orchestrator = createOrchestrator({
    prisma: prisma as never,
    redis: {} as never,
    workflowQueue: workflowQueue as never,
    publish: (async () => undefined) as never,
  });
  return { orchestrator, advanced };
}

const going = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, status: 'RUNNING', trigger: 'SCHEDULE' }));

describe('scheduled runs are never held (no limit since 2026-10-31)', () => {
  it('starts a scheduled run however many are going', async () => {
    const runs = [...going(200), { id: 'new', status: 'QUEUED', trigger: 'SCHEDULE' }];
    const { orchestrator } = fakeLab(runs);
    expect(await orchestrator.claimStart({ id: 'new', trigger: 'SCHEDULE', startedAt: null })).toBe(true);
    expect(runs.at(-1)!.status).toBe('RUNNING');
  });

  it('starts a run the operator started', async () => {
    const runs = [...going(25), { id: 'mine', status: 'QUEUED', trigger: 'MANUAL' }];
    const { orchestrator } = fakeLab(runs);
    expect(await orchestrator.claimStart({ id: 'mine', trigger: 'MANUAL', startedAt: null })).toBe(true);
  });

  it('releases every run held under the old limit, oldest first', async () => {
    const runs = [
      ...going(30),
      { id: 'later', status: 'QUEUED', trigger: 'SCHEDULE', createdAt: new Date(3) },
      { id: 'first', status: 'QUEUED', trigger: 'SCHEDULE', createdAt: new Date(1) },
      { id: 'second', status: 'QUEUED', trigger: 'SCHEDULE', createdAt: new Date(2) },
    ];
    const { orchestrator, advanced } = fakeLab(runs);
    expect(await orchestrator.releaseHeldRuns()).toBe(3);
    expect(advanced).toEqual(['first', 'second', 'later']);
  });
});

