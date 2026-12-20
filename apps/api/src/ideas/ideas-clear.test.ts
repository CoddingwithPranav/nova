import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import { IdeasService } from './ideas.service.js';

/** Clearing ideas and deleting a topic with its ideas (docs/ideas-studio.md, Clearing). */
function setup(niches: { key: string }[]) {
  const deleteMany = vi.fn(async ({ where }: { where: { nicheKey?: string } }) => ({ count: where.nicheKey ? 3 : 10 }));
  const client = { contentIdea: { deleteMany, groupBy: vi.fn(async () => []) } };
  let ideas = { enabled: true, hourLocal: 6, timeZone: 'UTC', count: 5, niches };
  const settings = {
    get: vi.fn(async () => ({ ideas })),
    update: vi.fn(async (patch: { ideas: typeof ideas }) => {
      ideas = patch.ideas;
    }),
  };
  const service = new IdeasService({ client } as unknown as PrismaService, {} as never, settings as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  return { service, deleteMany, settings, current: () => ideas };
}

describe('clearing ideas', () => {
  it('deletes every idea when no topic is named, and leaves the topics alone', async () => {
    const { service, deleteMany, settings } = setup([{ key: 'food' }]);
    expect(await service.clearIdeas(undefined, 'op')).toEqual({ deleted: 10 });
    expect(deleteMany).toHaveBeenCalledWith({ where: {} });
    expect(settings.update).not.toHaveBeenCalled();
  });

  it("deletes only one topic's ideas when one is named", async () => {
    const { service, deleteMany } = setup([{ key: 'food' }]);
    await service.clearIdeas('food', 'op');
    expect(deleteMany).toHaveBeenCalledWith({ where: { nicheKey: 'food' } });
  });
});

describe('deleting a topic with its ideas', () => {
  it('takes it off the topic list and deletes what was filed under it', async () => {
    const { service, deleteMany, current } = setup([{ key: 'food' }]);
    const result = await service.deleteTopic('food', 'op');
    expect(current().niches).toEqual([]);
    expect(deleteMany).toHaveBeenCalledWith({ where: { nicheKey: 'food' } });
    expect(result.deleted).toBe(3);
  });

  it('deletes an archived key, which is on no list, without touching the settings', async () => {
    const { service, settings, deleteMany } = setup([]);
    await service.deleteTopic('cute-animal-videos', 'op');
    expect(settings.update).not.toHaveBeenCalled();
    expect(deleteMany).toHaveBeenCalledWith({ where: { nicheKey: 'cute-animal-videos' } });
  });
});
