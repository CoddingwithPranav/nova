import { describe, expect, it } from 'vitest';
import { LogsService, logWhere } from './logs.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The log purge, and the filter it shares with the viewer.
 *
 * `logWhere` is the point of these tests. It is the one function both the log
 * viewer and the purge call, and it exists precisely so that "delete what I am
 * looking at" cannot come to mean something slightly different from what the
 * screen is showing.
 */

interface Row {
  id: string;
  level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
  createdAt: Date;
}

function fakePrisma(rows: Row[]) {
  const matches = (row: Row, where: Record<string, unknown>): boolean => {
    if (where['level'] && where['level'] !== row.level) return false;
    const createdAt = where['createdAt'] as { lt?: Date; gte?: Date } | undefined;
    if (createdAt?.lt && !(row.createdAt < createdAt.lt)) return false;
    if (createdAt?.gte && !(row.createdAt >= createdAt.gte)) return false;
    return true;
  };

  const client = {
    jobEvent: {
      findMany: async ({ where, take }: { where: Record<string, unknown>; take?: number }) => {
        const ids = where['id'] as { in: string[] } | undefined;
        const found = ids
          ? rows.filter((row) => ids.in.includes(row.id))
          : rows.filter((row) => matches(row, where));
        return (take ? found.slice(0, take) : found).map((row) => ({ ...row }));
      },
      count: async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((row) => matches(row, where)).length,
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        let count = 0;
        for (const id of where.id.in) {
          const index = rows.findIndex((row) => row.id === id);
          if (index >= 0) { rows.splice(index, 1); count += 1; }
        }
        return { count };
      },
    },
  };

  return { service: new LogsService({ client } as unknown as PrismaService), rows };
}

const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000);

describe('log purge', () => {
  it('clears DEBUG older than a week and leaves everything else', async () => {
    const { service, rows } = fakePrisma([
      { id: 'old-debug', level: 'DEBUG', createdAt: at(30) },
      { id: 'new-debug', level: 'DEBUG', createdAt: at(1) },
      { id: 'old-error', level: 'ERROR', createdAt: at(30) },
    ]);

    const result = await service.purge({ level: 'DEBUG', olderThanDays: 7, limit: 5000 });

    expect(result).toEqual({ deleted: 1, hasMore: false });
    expect(rows.map((row) => row.id).sort()).toEqual(['new-debug', 'old-error']);
  });

  it('has no status rule — a log line holds no lease and no bytes', async () => {
    // Deliberately the opposite of the job and run purges. Deleting the DEBUG
    // chatter of a job that is still running loses noise and nothing else.
    const { service, rows } = fakePrisma([{ id: 'a', level: 'DEBUG', createdAt: at(30) }]);
    await service.purge({ olderThanDays: 7, limit: 5000 });
    expect(rows).toHaveLength(0);
  });

  it('previews the same count it would delete', async () => {
    const many = Array.from({ length: 7 }, (_, index) => ({
      id: `e${index}`,
      level: 'DEBUG' as const,
      createdAt: at(30),
    }));
    const { service } = fakePrisma(many);

    const preview = await service.purgePreview({ olderThanDays: 7, limit: 5000 });
    const result = await service.purge({ olderThanDays: 7, limit: 5000 });

    expect(preview.matched).toBe(result.deleted);
  });

  it('stops at the limit and says there is more', async () => {
    const many = Array.from({ length: 10 }, (_, index) => ({
      id: `e${index}`,
      level: 'DEBUG' as const,
      createdAt: at(30),
    }));
    const { service } = fakePrisma(many);

    expect(await service.purge({ limit: 3 })).toEqual({ deleted: 3, hasMore: true });
  });

  it('reports an id it could not find rather than failing the batch', async () => {
    const { service } = fakePrisma([{ id: 'a', level: 'INFO', createdAt: at(1) }]);

    const result = await service.removeMany(['a', 'ghost']);

    expect(result.deleted).toBe(1);
    expect(result.results.find((r) => r.id === 'ghost')?.error).toBe('No such log entry');
  });
});

describe('logWhere', () => {
  it('maps the viewer filters the way the viewer always did', () => {
    expect(logWhere({ level: 'ERROR', jobId: 'j1', q: 'boom' })).toEqual({
      level: 'ERROR',
      jobId: 'j1',
      message: { contains: 'boom', mode: 'insensitive' },
    });
  });

  it('nests the workflow correlation fields under job.nodeRun', () => {
    expect(logWhere({ workflowId: 'w1', nodeId: 'n1' })).toEqual({
      job: { nodeRun: { nodeId: 'n1', run: { workflowId: 'w1' } } },
    });
  });

  it('turns olderThanDays into an exclusive cut-off', () => {
    const where = logWhere({ olderThanDays: 7 });
    const cutoff = (where.createdAt as { lt: Date }).lt;
    expect((Date.now() - cutoff.getTime()) / 86_400_000).toBeCloseTo(7, 1);
  });

  it('keeps the viewer window when both a window and an age are given', () => {
    const since = new Date('2026-01-01T00:00:00.000Z').toISOString();
    const where = logWhere({ since, olderThanDays: 7 });
    const range = where.createdAt as { gte: Date; lt: Date };
    expect(range.gte.toISOString()).toBe(since);
    expect(range.lt).toBeInstanceOf(Date);
  });

  it('produces an empty filter when nothing is asked for', () => {
    // "Purge everything" must be expressible, and must not accidentally carry
    // a stray date bound that makes it silently partial.
    expect(logWhere({})).toEqual({});
  });
});
