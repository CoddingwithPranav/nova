import { describe, expect, it, vi } from 'vitest';
import { NovaConversationsService } from './conversations.service.js';

/** Just the two Prisma calls clearing history makes. */
function service() {
  const rows = new Set(['a', 'b', 'busy']);
  const client = {
    novaConversation: {
      deleteMany: vi.fn(async ({ where }: { where: { id?: { notIn: string[] } } }) => {
        const keep = new Set(where.id?.notIn ?? []);
        let count = 0;
        for (const id of [...rows]) {
          if (keep.has(id)) continue;
          rows.delete(id);
          count += 1;
        }
        return { count };
      }),
      count: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((id) => rows.has(id)).length),
    },
  };
  const conversations = Object.create(NovaConversationsService.prototype) as NovaConversationsService;
  (conversations as unknown as { prisma: { client: typeof client } }).prisma = { client };
  return { conversations, rows, client };
}

describe('clearing Nova\'s history', () => {
  it('deletes every conversation but one with a turn in flight, and says it kept that one', async () => {
    const { conversations, rows } = service();
    expect(await conversations.removeAll(['busy'])).toEqual({ deleted: 2, skipped: 1 });
    expect([...rows]).toEqual(['busy']);
  });

  it('deletes everything when nothing is running', async () => {
    const { conversations, rows, client } = service();
    expect(await conversations.removeAll([])).toEqual({ deleted: 3, skipped: 0 });
    expect(rows.size).toBe(0);
    expect(client.novaConversation.count).not.toHaveBeenCalled();
  });
});
