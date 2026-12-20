import { describe, expect, it, vi } from 'vitest';
import { DevicesController } from './devices.controller.js';

const user = { id: 'u1' } as never;
const TOKEN = 'ExponentPushToken[phone-a]';

function build(row: Record<string, unknown> | null) {
  const updates: Array<{ where: unknown; data: Record<string, unknown> }> = [];
  const prisma = {
    client: {
      device: {
        findFirst: vi.fn(async () => row),
        updateMany: vi.fn(async (args: { where: unknown; data: Record<string, unknown> }) => {
          updates.push(args);
          return { count: row ? 1 : 0 };
        }),
      },
    },
  };
  return { controller: new DevicesController(prisma as never), prisma, updates };
}

describe('a phone’s notification choices', () => {
  it('reads whether this phone wants account alerts', async () => {
    const { controller, prisma } = build({ reviewsEnabled: true, reviewTopics: [], reviewUncategorised: false, accountAlerts: true });
    expect(await controller.reviewTopics(TOKEN, user)).toMatchObject({ accountAlerts: true });
    // Asked of this phone, by its own token and the signed-in user, and nothing else.
    expect(prisma.client.device.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { token: TOKEN, userId: 'u1' }, select: expect.objectContaining({ accountAlerts: true }) }),
    );
  });

  it('saves account alerts on this phone only — another phone on the same account is untouched', async () => {
    const { controller, updates } = build({});
    const saved = await controller.setReviewTopics(TOKEN, { reviewsEnabled: true, reviewTopics: [], reviewUncategorised: false, accountAlerts: true }, user);
    expect(saved.accountAlerts).toBe(true);
    expect(updates[0]).toEqual({ where: { token: TOKEN, userId: 'u1' }, data: expect.objectContaining({ accountAlerts: true }) });
  });

  it('a save from an older app, without the field, leaves account alerts as they were', async () => {
    const { controller, updates } = build({});
    await controller.setReviewTopics(TOKEN, { reviewsEnabled: false, reviewTopics: [], reviewUncategorised: false }, user);
    expect(updates[0]!.data['accountAlerts']).toBeUndefined();
  });

  it('refuses a phone that is not this user’s', async () => {
    const { controller } = build(null);
    await expect(controller.reviewTopics(TOKEN, user)).rejects.toMatchObject({ status: 404 });
  });
});
