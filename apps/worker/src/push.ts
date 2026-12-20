import type { PrismaClient } from '@homelab/db';
import type { HttpClient } from '@homelab/tool-sdk';
import { wantsAccountAlerts, wantsReview } from '@homelab/shared';
import { createLogger } from './logger.js';

const logger = createLogger('push');

/** Expo's push service — it relays to Firebase for Android (docs/mobile.md). */
export const EXPO_PUSH_URL = process.env['EXPO_PUSH_URL'] ?? 'https://exp.host/--/api/v2/push/send';

export interface PushMessage {
  title: string;
  body: string;
  /** Read by the app when the notification is tapped — e.g. `{ screen: 'accounts' }`. */
  data?: Record<string, string>;
  /** Android channel; the app creates `alerts` and `reviews`. */
  channelId?: 'alerts' | 'reviews';
}

export interface PushAudience {
  /**
   * The push is a review under this topic (null: none), so only the phones
   * that ticked it ring (`wantsReview`). Absent: every phone, as for an alert.
   */
  reviewCategory?: string | null;
  /**
   * An account alert (signed out, flagged, needs you): only the phones that
   * turned account alerts on ring. Per phone, not per user.
   */
  accountAlert?: true;
}

interface ExpoTicket {
  status: 'ok' | 'error';
  message?: string;
  details?: { error?: string };
}

/**
 * Sends a notification to every registered phone — or, for a review, every
 * phone that asked for its topic. Tokens Expo calls
 * `DeviceNotRegistered` (the app was uninstalled or signed out) are deleted,
 * so a dead phone does not accumulate failed sends. Never throws.
 */
export function createPushSender(deps: { prisma: Pick<PrismaClient, 'device'>; http: HttpClient }) {
  return {
    async send(message: PushMessage, audience: PushAudience = {}): Promise<number> {
      const review = 'reviewCategory' in audience;
      const rows = await deps.prisma.device
        .findMany({ select: { token: true, reviewsEnabled: true, reviewTopics: true, reviewUncategorised: true, accountAlerts: true } })
        .catch(() => []);
      const devices = review
        ? rows.filter((device) => wantsReview(device, audience.reviewCategory))
        : audience.accountAlert
          ? rows.filter((device) => wantsAccountAlerts(device))
          : rows;
      if (devices.length === 0) return 0;
      let sent = 0;
      for (let i = 0; i < devices.length; i += 100) {
        const batch = devices.slice(i, i + 100);
        const payload = batch.map((device) => ({
          to: device.token,
          title: message.title,
          body: message.body,
          sound: 'default',
          priority: 'high',
          channelId: message.channelId ?? 'alerts',
          ...(message.data ? { data: message.data } : {}),
        }));
        try {
          const response = await deps.http.request(EXPO_PUSH_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(payload),
            timeoutMs: 20_000,
            maxResponseBytes: 1024 * 1024,
          });
          const tickets = (JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8')) as { data?: ExpoTicket[] }).data ?? [];
          const gone = batch.filter((_, index) => tickets[index]?.details?.error === 'DeviceNotRegistered').map((device) => device.token);
          if (gone.length) await deps.prisma.device.deleteMany({ where: { token: { in: gone } } }).catch(() => undefined);
          sent += tickets.filter((ticket) => ticket.status === 'ok').length;
        } catch (error) {
          logger.warn('Could not send a push notification', { error: error instanceof Error ? error.message : String(error) });
        }
      }
      return sent;
    },
  };
}

export type PushSender = ReturnType<typeof createPushSender>;
