import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Subject, type Observable } from 'rxjs';
import { createRedisConnection, type Redis } from '@homelab/queue';
import {
  JOB_EVENTS_CHANNEL,
  platformEventSchema,
  type PlatformEvent,
} from '@homelab/shared';

/**
 * The bridge from the platform's Redis event channel to SSE.
 *
 * Producers are wherever the transition happened — the worker for job and node
 * events, the scheduler for reservations, the API itself for tool health — and
 * every connected dashboard subscribes to this one stream. Publishing rather
 * than polling means a progress tick reaches the browser in one hop and the
 * API stays horizontally scalable (docs/events.md).
 */
@Injectable()
export class EventsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EventsService.name);
  private readonly subscriber: Redis = createRedisConnection();
  private readonly publisher: Redis = createRedisConnection();
  private readonly stream = new Subject<PlatformEvent>();

  async onModuleInit(): Promise<void> {
    await this.subscriber.subscribe(JOB_EVENTS_CHANNEL);
    this.subscriber.on('message', (_channel, raw) => {
      const parsed = platformEventSchema.safeParse(safeJsonParse(raw));
      if (!parsed.success) {
        this.logger.warn(`Discarding malformed event: ${raw.slice(0, 200)}`);
        return;
      }
      this.stream.next(parsed.data);
    });
    this.logger.log(`Subscribed to ${JOB_EVENTS_CHANNEL}`);
  }

  asObservable(): Observable<PlatformEvent> {
    return this.stream.asObservable();
  }

  /**
   * Publishes an event the API itself produced.
   *
   * Sent through Redis rather than pushed straight onto the local subject, so
   * a second API instance's clients see it too. Failure is swallowed: an event
   * is a notification, and the database already holds the truth.
   */
  emit(event: PlatformEvent): void {
    void this.publisher
      .publish(JOB_EVENTS_CHANNEL, JSON.stringify(event))
      .catch(() => undefined);
  }

  async onModuleDestroy(): Promise<void> {
    this.stream.complete();
    await this.subscriber.unsubscribe(JOB_EVENTS_CHANNEL).catch(() => undefined);
    this.subscriber.disconnect();
    this.publisher.disconnect();
  }
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}
