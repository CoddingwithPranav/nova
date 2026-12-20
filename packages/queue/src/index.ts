import { Queue, QueueEvents, Worker, type Processor, type WorkerOptions } from 'bullmq';
import { Redis, type RedisOptions } from 'ioredis';

/** Single queue for all tool work — tools are distinguished by job name. */
export const JOBS_QUEUE = 'homelab-jobs';

/**
 * Orchestration only. Workflow advance messages are separated from tool work
 * so a saturated GPU queue can never stall the bookkeeping that decides what
 * runs next — an advance takes milliseconds and must not wait behind an hour
 * of video generation (docs/queue.md).
 */
export const WORKFLOW_QUEUE = 'homelab-workflow';

/** Payload put on the queue. Deliberately minimal: the Job row is the truth. */
export interface JobPayload {
  jobId: string;
  toolId: string;
}

/**
 * "Look at this run and start whatever is now ready." Carries no decisions —
 * the orchestrator re-derives them from the database, which is what makes a
 * duplicated message harmless.
 */
export interface WorkflowPayload {
  workflowRunId: string;
}

export interface RedisConnectionOptions {
  url?: string;
}

function redisUrl(options: RedisConnectionOptions = {}): string {
  const url = options.url ?? process.env.REDIS_URL;
  if (!url) throw new Error('REDIS_URL is not set — cannot connect to Redis.');
  return url;
}

/**
 * BullMQ requires maxRetriesPerRequest: null on the connections its blocking
 * commands use, otherwise long-running workers drop their jobs.
 */
export function createRedisConnection(options: RedisConnectionOptions = {}): Redis {
  const opts: RedisOptions = { maxRetriesPerRequest: null };
  return new Redis(redisUrl(options), opts);
}

export function createJobsQueue(connection: Redis): Queue<JobPayload> {
  return new Queue<JobPayload>(JOBS_QUEUE, {
    connection,
    defaultJobOptions: {
      // Per-tool attempt budgets are applied at enqueue time from the tool's
      // manifest; this is only the fallback for a job enqueued without one.
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      // Keep the queue small: durable history lives in Postgres.
      removeOnComplete: { age: 3600, count: 500 },
      removeOnFail: { age: 86400, count: 500 },
    },
  });
}

export function createWorkflowQueue(connection: Redis): Queue<WorkflowPayload> {
  return new Queue<WorkflowPayload>(WORKFLOW_QUEUE, {
    connection,
    defaultJobOptions: {
      // An advance is cheap and idempotent, so retry it freely.
      attempts: 5,
      backoff: { type: 'exponential', delay: 500 },
      removeOnComplete: { age: 600, count: 200 },
      removeOnFail: { age: 86400, count: 200 },
    },
  });
}

export function createJobsQueueEvents(connection: Redis): QueueEvents {
  return new QueueEvents(JOBS_QUEUE, { connection });
}

/**
 * Concurrency here is a ceiling, not the gate.
 *
 * Everything that reaches this queue has already been admitted by the resource
 * scheduler, so the real limit on parallelism is the lab's resource budget.
 * This number only caps how many admitted jobs one process runs at once.
 */
export function createJobsWorker(
  connection: Redis,
  processor: Processor<JobPayload>,
  options: Partial<WorkerOptions> = {},
): Worker<JobPayload> {
  return new Worker<JobPayload>(JOBS_QUEUE, processor, {
    connection,
    concurrency: Number(process.env.WORKER_CONCURRENCY ?? 4),
    ...options,
  });
}

export function createWorkflowWorker(
  connection: Redis,
  processor: Processor<WorkflowPayload>,
  options: Partial<WorkerOptions> = {},
): Worker<WorkflowPayload> {
  return new Worker<WorkflowPayload>(WORKFLOW_QUEUE, processor, {
    connection,
    // Advances for one run are serialised by a Redis lock, so a few in
    // parallel across different runs is safe and keeps latency low.
    concurrency: 4,
    ...options,
  });
}

export { Queue, QueueEvents, Worker };
export type { Job as BullJob } from 'bullmq';
export type { Redis };
