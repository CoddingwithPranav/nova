import { describe, expect, it, vi } from 'vitest';
import { createNodeMemory } from './node-memory.js';

interface Row { id: string; scope: string; value: unknown; jobId: string | null; workflowRunId: string | null; createdAt: Date }

function fakePrisma(rows: Row[], deadRuns: string[] = []) {
  const store = [...rows];
  const client = {
    store,
    nodeMemory: {
      findMany: vi.fn(async ({ where, take }: { where: { scope: string; OR?: unknown }; take: number }) => {
        const own = (where.OR as { workflowRunId: { not: string } }[] | undefined)?.[1]?.workflowRunId.not;
        return store
          .filter((row) => row.scope === where.scope && (own === undefined || row.workflowRunId !== own))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, take);
      }),
      deleteMany: vi.fn(async ({ where }: { where: Partial<Row> }) => {
        for (let i = store.length - 1; i >= 0; i -= 1) {
          const row = store[i]!;
          if (row.scope === where.scope && (where.workflowRunId ? row.workflowRunId === where.workflowRunId : row.jobId === where.jobId)) store.splice(i, 1);
        }
        return { count: 0 };
      }),
      create: vi.fn(async ({ data }: { data: Omit<Row, 'id' | 'createdAt'> }) => {
        store.push({ ...data, id: `m${store.length + 1}`, createdAt: new Date() });
      }),
    },
    workflowRun: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.filter((id) => deadRuns.includes(id)).map((id) => ({ id })),
      ),
    },
    $transaction: vi.fn(async (operations: Promise<unknown>[]) => Promise.all(operations)),
  };
  return client;
}

const at = (day: number) => new Date(`2026-09-${String(day).padStart(2, '0')}T00:00:00Z`);
const row = (id: string, run: string | null, day: number, episode: number): Row => ({
  id, scope: 'series:sabzi-squad', value: { episode }, jobId: `job-${id}`, workflowRunId: run, createdAt: at(day),
});

describe('node memory', () => {
  it('reads back oldest first, skipping this run and any run that failed', async () => {
    const prisma = fakePrisma([row('a', 'run1', 10, 1), row('b', 'run2', 11, 2), row('c', 'run3', 12, 3), row('d', 'now', 13, 4)], ['run2']);
    const memory = createNodeMemory(prisma as never, { jobId: 'job-x', workflowRunId: 'now' });
    const entries = await memory.recent('series:sabzi-squad', 5);
    expect(entries.map((entry) => entry.value['episode'])).toEqual([1, 3]);
  });

  it('keeps the latest ones when there are more than asked for', async () => {
    const prisma = fakePrisma([1, 2, 3, 4, 5].map((n) => row(`r${n}`, `run${n}`, n, n)));
    const memory = createNodeMemory(prisma as never, { jobId: 'job-x', workflowRunId: 'now' });
    expect((await memory.recent('series:sabzi-squad', 2)).map((entry) => entry.value['episode'])).toEqual([4, 5]);
  });

  it('remembers a run once, however many times its node ran', async () => {
    const prisma = fakePrisma([]);
    const memory = createNodeMemory(prisma as never, { jobId: 'job-1', workflowRunId: 'run9' });
    await memory.append('series:sabzi-squad', { episode: 7, title: 'first try' });
    await memory.append('series:sabzi-squad', { episode: 7, title: 'regenerated' });
    expect(prisma.store.map((entry) => (entry.value as { title: string }).title)).toEqual(['regenerated']);
  });
});
