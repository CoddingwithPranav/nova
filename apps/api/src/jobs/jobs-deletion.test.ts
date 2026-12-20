import { describe, expect, it } from 'vitest';
import type { JobStatus } from '@homelab/shared';
import { JobsService, jobPurgeWhere } from './jobs.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * What bulk deletion must and must not do.
 *
 * Prisma is stood in for rather than run against a database: the assertions
 * here are about which rows are chosen and in what order the writes happen —
 * artifacts detached *before* the jobs go — not about SQL. The fake records
 * every call so the ordering can be asserted, because that ordering is the
 * whole safety property.
 */

interface Row {
  id: string;
  status: JobStatus;
  createdAt: Date;
  toolId: string;
}

function fakePrisma(rows: Row[]) {
  const calls: string[] = [];
  const artifactJobIds = new Map<string, string | null>();

  const tx = {
    artifact: {
      updateMany: async ({ where, data }: { where: { jobId: { in: string[] } }; data: { jobId: null } }) => {
        calls.push(`detach:${where.jobId.in.join(',')}`);
        for (const jobId of where.jobId.in) artifactJobIds.set(jobId, data.jobId);
        return { count: where.jobId.in.length };
      },
    },
    job: {
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        calls.push(`delete:${where.id.in.join(',')}`);
        let count = 0;
        for (const id of where.id.in) {
          const index = rows.findIndex((row) => row.id === id);
          if (index >= 0) { rows.splice(index, 1); count += 1; }
        }
        return { count };
      },
    },
  };

  const matches = (row: Row, where: Record<string, unknown>): boolean => {
    const status = where['status'] as JobStatus | { in: JobStatus[] } | undefined;
    if (status && typeof status === 'object' && !status.in.includes(row.status)) return false;
    if (status && typeof status === 'string' && status !== row.status) return false;
    if (where['toolId'] && where['toolId'] !== row.toolId) return false;
    const createdAt = where['createdAt'] as { lt: Date } | undefined;
    if (createdAt && !(row.createdAt < createdAt.lt)) return false;
    return true;
  };

  const client = {
    $transaction: async (fn: (t: typeof tx) => Promise<number>) => fn(tx),
    job: {
      findMany: async ({ where, take }: { where: Record<string, unknown>; take?: number }) => {
        const ids = where['id'] as { in: string[] } | undefined;
        const found = ids
          ? rows.filter((row) => ids.in.includes(row.id))
          : rows.filter((row) => matches(row, where));
        return (take ? found.slice(0, take) : found).map((row) => ({ ...row }));
      },
      count: async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((row) => matches(row, where)).length,
    },
  };

  return {
    service: new JobsService({ client } as unknown as PrismaService, {} as never, {} as never, {} as never),
    calls,
    artifactJobIds,
    rows,
  };
}

const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000);

describe('bulk delete', () => {
  it('refuses a job that is still running, and deletes the rest', async () => {
    const { service, rows } = fakePrisma([
      { id: 'a', status: 'COMPLETED', createdAt: at(1), toolId: 'echo' },
      { id: 'b', status: 'RUNNING', createdAt: at(1), toolId: 'echo' },
      { id: 'c', status: 'FAILED', createdAt: at(1), toolId: 'echo' },
    ]);

    const result = await service.removeMany(['a', 'b', 'c']);

    expect(result.deleted).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.results.find((r) => r.id === 'b')).toEqual({
      id: 'b',
      deleted: false,
      // A running job holds a queue entry and, once RESERVED, a resource lease
      // the ledger is still counting. The message has to say what to do.
      error: 'Still running — cancel it first',
    });
    expect(rows.map((row) => row.id)).toEqual(['b']);
  });

  it('detaches artifacts before deleting the jobs', async () => {
    const { service, calls } = fakePrisma([
      { id: 'a', status: 'COMPLETED', createdAt: at(1), toolId: 'echo' },
    ]);

    await service.removeMany(['a']);

    // The order is the safety property: Artifact.jobId cascades, so deleting
    // the job first would take the rows and strand the bytes.
    expect(calls).toEqual(['detach:a', 'delete:a']);
  });

  it('reports an id that does not exist rather than failing the batch', async () => {
    const { service } = fakePrisma([{ id: 'a', status: 'COMPLETED', createdAt: at(1), toolId: 'echo' }]);

    const result = await service.removeMany(['a', 'ghost']);

    expect(result.deleted).toBe(1);
    expect(result.results.find((r) => r.id === 'ghost')?.error).toBe('No such job');
  });

  it('deduplicates repeated ids', async () => {
    const { service, calls } = fakePrisma([{ id: 'a', status: 'COMPLETED', createdAt: at(1), toolId: 'echo' }]);

    const result = await service.removeMany(['a', 'a']);

    expect(result.results).toHaveLength(1);
    expect(calls).toEqual(['detach:a', 'delete:a']);
  });
});

describe('purge', () => {
  it('never touches a job that is not terminal, even when the filter matches its age', async () => {
    const { service, rows } = fakePrisma([
      { id: 'old-done', status: 'COMPLETED', createdAt: at(30), toolId: 'echo' },
      // The case this guards: a long Kaggle generation submitted a month ago
      // and still going. Old enough for the filter, alive in the queue.
      { id: 'old-running', status: 'RUNNING', createdAt: at(30), toolId: 'kaggle.video' },
    ]);

    const result = await service.purge({ olderThanDays: 7, limit: 5000 });

    expect(result.deleted).toBe(1);
    expect(rows.map((row) => row.id)).toEqual(['old-running']);
  });

  it('stops at the limit and says there is more', async () => {
    const many = Array.from({ length: 10 }, (_, index) => ({
      id: `job-${index}`,
      status: 'COMPLETED' as JobStatus,
      createdAt: at(30),
      toolId: 'echo',
    }));
    const { service } = fakePrisma(many);

    const result = await service.purge({ limit: 4 });

    expect(result.deleted).toBe(4);
    expect(result.hasMore).toBe(true);
  });

  it('reports hasMore false once the filter is exhausted', async () => {
    const { service } = fakePrisma([
      { id: 'a', status: 'COMPLETED', createdAt: at(30), toolId: 'echo' },
    ]);

    const result = await service.purge({ limit: 5000 });

    expect(result).toEqual({ deleted: 1, hasMore: false });
  });

  it('previews without deleting', async () => {
    const { service, rows } = fakePrisma([
      { id: 'a', status: 'COMPLETED', createdAt: at(30), toolId: 'echo' },
      { id: 'b', status: 'FAILED', createdAt: at(30), toolId: 'echo' },
    ]);

    expect(await service.purgePreview({ limit: 5000 })).toEqual({ matched: 2 });
    expect(rows).toHaveLength(2);
  });

  it('caps the preview at the limit, so the count matches what a purge would do', async () => {
    const many = Array.from({ length: 10 }, (_, index) => ({
      id: `job-${index}`,
      status: 'COMPLETED' as JobStatus,
      createdAt: at(30),
      toolId: 'echo',
    }));
    const { service } = fakePrisma(many);

    expect(await service.purgePreview({ limit: 3 })).toEqual({ matched: 3 });
  });
});

describe('jobPurgeWhere', () => {
  it('defaults to every terminal status rather than every status', () => {
    expect(jobPurgeWhere({ limit: 5000 })).toEqual({
      status: { in: ['COMPLETED', 'FAILED', 'CANCELLED'] },
    });
  });

  it('narrows to one status when asked', () => {
    expect(jobPurgeWhere({ status: 'FAILED', limit: 5000 })).toEqual({ status: 'FAILED' });
  });

  it('turns olderThanDays into a cut-off', () => {
    const where = jobPurgeWhere({ olderThanDays: 7, limit: 5000 });
    const cutoff = (where.createdAt as { lt: Date }).lt;
    const days = (Date.now() - cutoff.getTime()) / 86_400_000;
    expect(days).toBeCloseTo(7, 1);
  });

  it('omits the date filter entirely when no age is given', () => {
    expect(jobPurgeWhere({ limit: 5000 }).createdAt).toBeUndefined();
  });
});
