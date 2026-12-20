import type { Redis } from '@homelab/queue';
import { JOB_EVENTS_CHANNEL, type PlatformEvent } from '@homelab/shared';

/**
 * Publishes lifecycle events to the one channel the API bridges to SSE.
 *
 * Failures are swallowed on purpose: an event is a notification, not a record.
 * The database already holds the truth, so a Redis hiccup must never fail a
 * job that actually succeeded (docs/events.md).
 */
export function createPublisher(redis: Redis) {
  return async function publish(event: PlatformEvent): Promise<void> {
    await redis.publish(JOB_EVENTS_CHANNEL, JSON.stringify(event)).catch(() => undefined);
  };
}

export type Publish = ReturnType<typeof createPublisher>;
