import { describe, expect, it, vi } from 'vitest';
import type { HttpClient } from '@homelab/tool-sdk';
import { createPushSender } from './push.js';

/**
 * Expo's documented ticket shapes (docs.expo.dev/push-notifications/sending-notifications):
 * replace with a response captured from nova's first real send.
 */
const tickets = { data: [{ status: 'ok', id: 'XXXX-1' }, { status: 'error', message: '"ExponentPushToken[b]" is not a registered push notification recipient', details: { error: 'DeviceNotRegistered' } }] };

describe('push notifications', () => {
  it('sends to every phone and forgets one Expo says is gone', async () => {
    const deleted: string[][] = [];
    const prisma = {
      device: {
        findMany: vi.fn(async () => [{ token: 'ExponentPushToken[a]' }, { token: 'ExponentPushToken[b]' }]),
        deleteMany: vi.fn(async ({ where }: { where: { token: { in: string[] } } }) => {
          deleted.push(where.token.in);
          return { count: where.token.in.length };
        }),
      },
    };
    let sent: unknown = null;
    const http: HttpClient = {
      request: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        sent = JSON.parse(String(init?.body));
        return { status: 200, statusText: '', headers: {}, url: '', redirects: [], durationMs: 1, body: Buffer.from(JSON.stringify(tickets)) };
      }),
    };
    const count = await createPushSender({ prisma: prisma as never, http }).send({ title: 'Flow flagged an account', body: 'x', data: { screen: 'accounts' } });
    expect(count).toBe(1);
    expect(sent).toMatchObject([{ to: 'ExponentPushToken[a]', title: 'Flow flagged an account', channelId: 'alerts', data: { screen: 'accounts' } }, { to: 'ExponentPushToken[b]' }]);
    expect(deleted).toEqual([['ExponentPushToken[b]']]);
  });

  it('sends nothing, and asks nobody, with no phone registered', async () => {
    const http = { request: vi.fn() };
    const prisma = { device: { findMany: vi.fn(async () => []), deleteMany: vi.fn() } };
    expect(await createPushSender({ prisma: prisma as never, http: http as never }).send({ title: 't', body: 'b' })).toBe(0);
    expect(http.request).not.toHaveBeenCalled();
  });

  describe('a review rings only the phones that ticked its topic', () => {
    const phones = [
      { token: 'ExponentPushToken[kitchen]', reviewsEnabled: true, reviewTopics: ['kitchen tips'], reviewUncategorised: false, accountAlerts: true },
      { token: 'ExponentPushToken[other]', reviewsEnabled: true, reviewTopics: [], reviewUncategorised: true, accountAlerts: false },
      { token: 'ExponentPushToken[muted]', reviewsEnabled: false, reviewTopics: ['kitchen tips'], reviewUncategorised: true, accountAlerts: false },
    ];
    function harness() {
      const sent: Array<Array<{ to: string }>> = [];
      const prisma = { device: { findMany: vi.fn(async () => phones), deleteMany: vi.fn() } };
      const http = {
        request: vi.fn(async (_url: string, init?: { body?: unknown }) => {
          const batch = JSON.parse(String(init?.body)) as Array<{ to: string }>;
          sent.push(batch);
          return { status: 200, statusText: '', headers: {}, url: '', redirects: [], durationMs: 1, body: Buffer.from(JSON.stringify({ data: batch.map(() => ({ status: 'ok' })) })) };
        }),
      };
      return { sender: createPushSender({ prisma: prisma as never, http: http as never }), sent, http };
    }
    const review = { title: 'Ready to review', body: 'b', channelId: 'reviews' as const };

    it('a ticked topic in another case rings that phone alone', async () => {
      const { sender, sent } = harness();
      expect(await sender.send(review, { reviewCategory: 'Kitchen Tips' })).toBe(1);
      expect(sent.flat().map((m) => m.to)).toEqual(['ExponentPushToken[kitchen]']);
    });

    it('an unticked topic asks nobody', async () => {
      const { sender, http } = harness();
      expect(await sender.send(review, { reviewCategory: 'Space facts' })).toBe(0);
      expect(http.request).not.toHaveBeenCalled();
    });

    it('a review with no topic rings the phones that asked for "Other"', async () => {
      const { sender, sent } = harness();
      await sender.send(review, { reviewCategory: null });
      expect(sent.flat().map((m) => m.to)).toEqual(['ExponentPushToken[other]']);
    });

    it('a plain alert, not marked as an account alert, still reaches every phone', async () => {
      const { sender, sent } = harness();
      expect(await sender.send({ title: 'Something', body: 'x' })).toBe(3);
      expect(sent.flat()).toHaveLength(3);
    });

    it('an account alert rings only the phones that turned account alerts on, whatever their review choices', async () => {
      // Two phones may be signed in to the same account; each chooses for itself.
      const { sender, sent } = harness();
      expect(await sender.send({ title: 'Flow flagged an account', body: 'x' }, { accountAlert: true })).toBe(1);
      expect(sent.flat().map((m) => m.to)).toEqual(['ExponentPushToken[kitchen]']);
    });
  });
});
