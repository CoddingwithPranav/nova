import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@homelab/db';
import { ingestIdeasOutput } from './ideas-ingest.js';

describe('ingestIdeasOutput', () => {
  it('files an idea the video model would refuse as dismissed, with its cues, and keeps the rest new', async () => {
    const createMany = vi.fn(async () => ({ count: 2 }));
    const prisma = { contentIdea: { findMany: vi.fn(async () => []), createMany } } as unknown as PrismaClient;
    const line = await ingestIdeasOutput(prisma, {
      id: 'job1',
      input: { nicheKey: 'wildvista' },
      output: {
        ideas: [
          { title: 'Aurora tundra', hook: 'Blue ice glows', videoPrompt: 'An endless tundra of bioluminescent blue ice under a gas giant.' },
          { title: 'Butterfly bench', hook: 'Pink butterflies rise', videoPrompt: 'A young girl sits on a bench as butterflies rise.' },
        ],
      },
    });
    const rows = (createMany.mock.calls[0] as unknown as [{ data: Array<{ title: string; status?: string; payload: { screened?: string[] } }> }])[0].data;
    expect(rows[0]).not.toHaveProperty('status');
    expect(rows[1]).toMatchObject({ status: 'DISMISSED', payload: { screened: ['a girl or boy'] } });
    expect(line).toMatch(/1 new idea for wildvista \(1 set aside/);
  });
});
