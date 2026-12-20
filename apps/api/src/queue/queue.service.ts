import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  createJobsQueue,
  createJobsQueueEvents,
  createRedisConnection,
  createWorkflowQueue,
  type JobPayload,
  type Queue,
  type QueueEvents,
  type Redis,
  type WorkflowPayload,
} from '@homelab/queue';
import { cancelKey } from '@homelab/shared';
import { ResourceLedger } from '@homelab/scheduler';

/**
 * The API's window onto Redis.
 *
 * It no longer enqueues tool work — the resource scheduler in the worker owns
 * admission, so the API only writes the Job row (docs/resource-scheduler.md).
 * What remains is cancellation, workflow triggering, and read access to the
 * resource ledger for the /system panel.
 */
@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);

  /** Blocking BullMQ commands need their own connection, separate from the
   *  one used for ordinary commands like the cancel flag. */
  /** Exposed for the webhook rate limiter, which needs plain INCR/EXPIRE. */
  readonly redis: Redis = createRedisConnection();
  private readonly connection: Redis = this.redis;
  private readonly eventsConnection: Redis = createRedisConnection();
  readonly queue: Queue<JobPayload> = createJobsQueue(this.connection);
  readonly workflowQueue: Queue<WorkflowPayload> = createWorkflowQueue(this.connection);
  readonly queueEvents: QueueEvents = createJobsQueueEvents(this.eventsConnection);
  readonly ledger = new ResourceLedger(this.connection);

  /** Asks the orchestrator to look at a run and start whatever is now ready. */
  async advanceWorkflow(workflowRunId: string): Promise<void> {
    await this.workflowQueue.add('advance', { workflowRunId });
  }

  /**
   * Removes a job that has not started yet. Returns false if it is already
   * running — the caller then falls back to the cancel flag.
   */
  async removeIfWaiting(jobId: string): Promise<boolean> {
    const job = await this.queue.getJob(jobId);
    if (!job) return false;
    const state = await job.getState();
    if (state === 'active') return false;
    await job.remove();
    return true;
  }

  /** Cooperative cancellation for a running job — the worker polls this. */
  async requestCancel(jobId: string): Promise<void> {
    await this.connection.set(cancelKey(jobId), '1', 'EX', 3600);
  }

  async clearCancel(jobId: string): Promise<void> {
    await this.connection.del(cancelKey(jobId));
  }

  /**
   * Hands a reservation back when the API cancels a job the worker will never
   * pick up. A worker that has the job releases its own lease; this covers the
   * case where nothing ever will.
   */
  async releaseResources(jobId: string): Promise<void> {
    await this.ledger.release(jobId).catch(() => undefined);
  }

  /** Depth of the execution queue, for the /system panel. */
  async counts(): Promise<Record<string, number>> {
    return this.queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed');
  }

  async isReachable(): Promise<boolean> {
    return this.connection
      .ping()
      .then(() => true)
      .catch(() => false);
  }

  async onModuleDestroy(): Promise<void> {
    await this.queueEvents.close();
    await this.queue.close();
    await this.workflowQueue.close();
    this.connection.disconnect();
    this.eventsConnection.disconnect();
    this.logger.log('Queue connections closed');
  }
}
