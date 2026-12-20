import { describe, expect, it } from 'vitest';
import type { WorkflowRunStatus } from '@homelab/shared';
import { RunsService, runPurgeWhere } from './runs.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Deleting a workflow run, and the jobs its nodes produced.
 *
 * The ordering is the whole test. `WorkflowRun` cascades to `NodeRun`, but
 * `Job.nodeRunId` is `SetNull` — so the jobs must be found and removed *before*
 * the run goes, or there is nothing left to find them by and they survive as
 * history nothing can attribute to anything.
 */

interface RunRow {
  id: string;
  status: WorkflowRunStatus;
  createdAt: Date;
  workflowId: string;
}

function fakePrisma(runs: RunRow[], jobsByRun: Record<string, string[]> = {}) {
  const calls: string[] = [];

  const tx = {
    artifact: {
      updateMany: async ({ where }: { where: { jobId: { in: string[] } } }) => {
        calls.push(`detach:${where.jobId.in.join(',')}`);
        return { count: where.jobId.in.length };
      },
    },
    job: {
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        calls.push(`delete-jobs:${where.id.in.join(',')}`);
        return { count: where.id.in.length };
      },
    },
  };

  const matches = (row: RunRow, where: Record<string, unknown>): boolean => {
    const status = where['status'] as WorkflowRunStatus | { in: WorkflowRunStatus[] } | undefined;
    if (status && typeof status === 'object' && !status.in.includes(row.status)) return false;
    if (status && typeof status === 'string' && status !== row.status) return false;
    if (where['workflowId'] && where['workflowId'] !== row.workflowId) return false;
    const createdAt = where['createdAt'] as { lt: Date } | undefined;
    if (createdAt && !(row.createdAt < createdAt.lt)) return false;
    return true;
  };

  const client = {
    $transaction: async (fn: (t: typeof tx) => Promise<number>) => fn(tx),
    job: {
      findMany: async ({ where }: { where: { nodeRun: { workflowRunId: { in: string[] } } } }) => {
        const runIds = where.nodeRun.workflowRunId.in;
        return runIds.flatMap((runId) => (jobsByRun[runId] ?? []).map((id) => ({ id })));
      },
    },
    workflowRun: {
      findMany: async ({ where, take }: { where: Record<string, unknown>; take?: number }) => {
        const ids = where['id'] as { in: string[] } | undefined;
        const found = ids
          ? runs.filter((row) => ids.in.includes(row.id))
          : runs.filter((row) => matches(row, where));
        return (take ? found.slice(0, take) : found).map((row) => ({ ...row }));
      },
      count: async ({ where }: { where: Record<string, unknown> }) =>
        runs.filter((row) => matches(row, where)).length,
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        calls.push(`delete-runs:${where.id.in.join(',')}`);
        let count = 0;
        for (const id of where.id.in) {
          const index = runs.findIndex((row) => row.id === id);
          if (index >= 0) { runs.splice(index, 1); count += 1; }
        }
        return { count };
      },
    },
  };

  return {
    service: new RunsService({ client } as unknown as PrismaService, {} as never, {} as never, {} as never, {} as never, {} as never),
    calls,
    runs,
  };
}

const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000);

describe('bulk delete runs', () => {
  it('deletes the run and the jobs its nodes produced, jobs first', async () => {
    const { service, calls } = fakePrisma(
      [{ id: 'r1', status: 'COMPLETED', createdAt: at(1), workflowId: 'w1' }],
      { r1: ['j1', 'j2'] },
    );

    await service.removeMany(['r1']);

    // Jobs before the run, and artifacts detached before the jobs. Any other
    // order loses something.
    expect(calls).toEqual(['detach:j1,j2', 'delete-jobs:j1,j2', 'delete-runs:r1']);
  });

  it('refuses a run that is still running', async () => {
    const { service, runs } = fakePrisma([
      { id: 'done', status: 'COMPLETED', createdAt: at(1), workflowId: 'w1' },
      { id: 'live', status: 'RUNNING', createdAt: at(1), workflowId: 'w1' },
    ]);

    const result = await service.removeMany(['done', 'live']);

    expect(result.deleted).toBe(1);
    expect(result.results.find((r) => r.id === 'live')?.error).toBe(
      'Still running — cancel it first',
    );
    expect(runs.map((row) => row.id)).toEqual(['live']);
  });

  it('handles a run with no jobs at all', async () => {
    const { service, calls } = fakePrisma(
      [{ id: 'r1', status: 'CANCELLED', createdAt: at(1), workflowId: 'w1' }],
      {},
    );

    const result = await service.removeMany(['r1']);

    expect(result.deleted).toBe(1);
    // No empty detach/delete pair: deleteJobsDetachingArtifacts returns early
    // on an empty list rather than issuing `IN ()`.
    expect(calls).toEqual(['delete-runs:r1']);
  });

  it('reports an id that does not exist', async () => {
    const { service } = fakePrisma([]);
    const result = await service.removeMany(['ghost']);
    expect(result.results[0]).toEqual({ id: 'ghost', deleted: false, error: 'No such run' });
  });
});

describe('purge runs', () => {
  it('leaves a live run alone however old it is', async () => {
    const { service, runs } = fakePrisma([
      { id: 'old-done', status: 'COMPLETED', createdAt: at(30), workflowId: 'w1' },
      { id: 'old-live', status: 'RUNNING', createdAt: at(30), workflowId: 'w1' },
    ]);

    const result = await service.purge({ olderThanDays: 7, limit: 5000 });

    expect(result.deleted).toBe(1);
    expect(runs.map((row) => row.id)).toEqual(['old-live']);
  });

  it('narrows to one workflow when asked', async () => {
    const { service, runs } = fakePrisma([
      { id: 'a', status: 'COMPLETED', createdAt: at(30), workflowId: 'w1' },
      { id: 'b', status: 'COMPLETED', createdAt: at(30), workflowId: 'w2' },
    ]);

    await service.purge({ workflowId: 'w1', limit: 5000 });

    expect(runs.map((row) => row.id)).toEqual(['b']);
  });

  it('previews without deleting', async () => {
    const { service, runs } = fakePrisma([
      { id: 'a', status: 'FAILED', createdAt: at(30), workflowId: 'w1' },
    ]);

    expect(await service.purgePreview({ limit: 5000 })).toEqual({ matched: 1 });
    expect(runs).toHaveLength(1);
  });
});

describe('runPurgeWhere', () => {
  it('defaults to the terminal statuses only', () => {
    expect(runPurgeWhere({ limit: 5000 })).toEqual({
      status: { in: ['COMPLETED', 'FAILED', 'CANCELLED'] },
    });
  });

  it('carries the workflow filter through', () => {
    expect(runPurgeWhere({ workflowId: 'w1', limit: 5000 })).toEqual({
      status: { in: ['COMPLETED', 'FAILED', 'CANCELLED'] },
      workflowId: 'w1',
    });
  });
});
