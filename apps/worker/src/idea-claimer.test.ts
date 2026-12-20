import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '@homelab/db';
import { createIdeaClaimer } from './idea-claimer.js';

interface Row {
  id: string;
  nicheKey: string;
  title: string;
  hook: string;
  story: string;
  status: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

/** Just enough of Prisma for the claimer: rows in memory, updateMany honouring its status guard. */
function fake(rows: Row[]) {
  const matches = (row: Row, where: Record<string, unknown>) => {
    if (where['nicheKey'] && row.nicheKey !== where['nicheKey']) return false;
    const status = where['status'];
    if (typeof status === 'string' && row.status !== status) return false;
    if (status && typeof status === 'object' && !(status as { in: string[] }).in.includes(row.status)) return false;
    if (where['id'] && row.id !== where['id']) return false;
    const payload = where['payload'] as { path: string[]; equals: unknown } | undefined;
    if (payload) {
      let value: unknown = row.payload;
      for (const key of payload.path) value = (value as Record<string, unknown> | undefined)?.[key];
      if (value !== payload.equals) return false;
    }
    return true;
  };
  const client = {
    labSetting: { findUnique: async () => ({ key: 'ideas', value: { enabled: true, hourLocal: 6, timeZone: 'UTC', count: 5, niches: [{ key: 'glass', label: 'Glass fruit', niche: 'glass fruit slicing', cadence: 'daily', format: 'showcase' }] } }) },
    contentIdea: {
      // Copies, as Prisma returns: a run holds what it read, not the live row.
      findFirst: async ({ where }: { where: Record<string, unknown> }) => structuredClone(rows.find((row) => matches(row, where)) ?? null),
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        structuredClone(rows.filter((row) => matches(row, where)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: { status: string; payload: Record<string, unknown> } }) => {
        const hit = rows.filter((row) => matches(row, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
    },
  };
  return client as unknown as PrismaClient;
}

const idea = (id: string, minutes: number, extra: Partial<Row> = {}): Row => ({
  id,
  nicheKey: 'glass',
  title: `Idea ${id}`,
  hook: 'a hook',
  story: 'a story',
  status: 'NEW',
  payload: { videoPrompt: `prompt ${id}` },
  createdAt: new Date(Date.UTC(2026, 8, 27, 0, minutes)),
  ...extra,
});

describe('ctx.ideas.claimNext', () => {
  it('takes the oldest unused idea, marks it USED for this run, and names the topic', async () => {
    const rows = [idea('b', 5), idea('a', 1)];
    const claimed = await createIdeaClaimer(fake(rows), { jobId: 'job1', workflowRunId: 'run1' }).claimNext('glass');
    expect(claimed).toMatchObject({ id: 'a', topicLabel: 'Glass fruit', format: 'showcase', videoPrompt: 'prompt a', videoModel: 'Omni 1.2', originality: 'original', language: 'English', direction: '' });
    expect(rows.find((r) => r.id === 'a')).toMatchObject({ status: 'USED', payload: { usedBy: { jobId: 'job1', workflowRunId: 'run1' } } });
  });

  it('never takes an example, a dismissed or an already used idea', async () => {
    const rows = [idea('ex', 1, { status: 'SAVED', payload: { example: true, videoPrompt: 'x' } }), idea('gone', 2, { status: 'DISMISSED' }), idea('done', 3, { status: 'USED' })];
    expect(await createIdeaClaimer(fake(rows), { jobId: 'j', workflowRunId: null }).claimNext('glass')).toBeNull();
  });

  it('hands a retry of the same job the idea it already took', async () => {
    const rows = [idea('a', 1), idea('b', 2)];
    const prisma = fake(rows);
    const first = await createIdeaClaimer(prisma, { jobId: 'job1', workflowRunId: 'run1' }).claimNext('glass');
    const again = await createIdeaClaimer(prisma, { jobId: 'job1', workflowRunId: 'run1' }).claimNext('glass');
    expect(again?.id).toBe(first?.id);
    expect(rows.find((r) => r.id === 'b')?.status).toBe('NEW');
  });

  it('gives two runs two different ideas', async () => {
    const prisma = fake([idea('a', 1), idea('b', 2)]);
    const [x, y] = await Promise.all([
      createIdeaClaimer(prisma, { jobId: 'j1', workflowRunId: 'r1' }).claimNext('glass'),
      createIdeaClaimer(prisma, { jobId: 'j2', workflowRunId: 'r2' }).claimNext('glass'),
    ]);
    expect(new Set([x?.id, y?.id])).toEqual(new Set(['a', 'b']));
  });
});
