import './load-env.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '@homelab/db';
import { Redis } from 'ioredis';
import { LEDGER_KEY, ResourceLedger } from '@homelab/scheduler';
import { recoverOrphanedJobs } from './recovery.js';

/**
 * Against the real Postgres and Redis, on purpose.
 *
 * What is being tested is agreement between two stores — the live lease in
 * Redis and its durable mirror in Postgres — so a fake for either one would
 * prove nothing about the case that actually broke: a job running for longer
 * than one lease TTL.
 */
const hasDatabase = Boolean(process.env['DATABASE_URL']);
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://localhost:6380';

let redis: Redis | null = null;
try {
  redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
  await redis.connect();
} catch {
  redis?.disconnect();
  redis = null;
}

const describeLab = hasDatabase && redis ? describe : describe.skip;

let prisma: PrismaClient;
/**
 * A real registered tool, because the retry budget is read from its manifest.
 *
 * An unregistered id is deliberately *not* retryable — there is nothing left
 * to run — so a made-up id here would test the give-up path while claiming to
 * test the retry one.
 */
const TOOL_ID = 'echo';
const created: string[] = [];

async function makeRunningJob(leaseExpiresAt: Date, attempts = 1): Promise<string> {
  const job = await prisma.job.create({
    data: { toolId: TOOL_ID, status: 'RUNNING', input: {}, startedAt: new Date(), attempts },
  });
  created.push(job.id);
  await prisma.resourceLease.create({
    data: { jobId: job.id, toolId: TOOL_ID, vramMb: 6000, gpu: true, expiresAt: leaseExpiresAt },
  });
  return job.id;
}

beforeAll(async () => {
  if (!hasDatabase || !redis) return;
  prisma = createPrismaClient();
  await prisma.$connect();
  await prisma.tool.upsert({ where: { id: TOOL_ID }, create: { id: TOOL_ID }, update: {} });
});

afterEach(async () => {
  if (!hasDatabase || !redis) return;
  if (created.length > 0) {
    await prisma.job.deleteMany({ where: { id: { in: created } } });
    for (const id of created) await redis.hdel(LEDGER_KEY, id);
    created.length = 0;
  }
});

afterAll(async () => {
  if (redis) redis.disconnect();
  if (!hasDatabase || !prisma) return;
  // The Tool row is deliberately left alone: `echo` is a real registered tool
  // that the lab's own jobs reference, and deleting it violates their foreign
  // key. Only the rows this file created are cleaned up, in afterEach.
  await prisma.$disconnect();
});

describeLab('recoverOrphanedJobs', () => {
  it('leaves a long-running job alone while its Redis lease is live', async () => {
    const ledger = new ResourceLedger(redis as Redis);
    // The mirror row is written once at admission and carries the TTL from
    // that moment; a 90-minute video job is still running long after it reads
    // as expired, and the worker's heartbeat is what says so.
    const jobId = await makeRunningJob(new Date(Date.now() - 60_000));
    await ledger.reserve(
      jobId,
      TOOL_ID,
      { cpuCores: 1, memoryMb: 1000, vramMb: 6000, gpu: true, concurrency: 1, pool: null, lane: null },
      { cpuCores: 16, memoryMb: 64_000, vramMb: 16_000, gpuSlots: 4, source: 'configured' },
    );

    const result = await recoverOrphanedJobs(prisma, redis as Redis);

    expect(result.failedJobs).toBe(0);
    expect((await prisma.job.findUnique({ where: { id: jobId } }))?.status).toBe('RUNNING');
    // And its mirror row survives, so the next sweep does not read it as a
    // job with no lease at all.
    expect(await prisma.resourceLease.findUnique({ where: { jobId } })).not.toBeNull();
  });

  it('drops the stale queue entry before requeueing, or the retry skips admission', async () => {
    // The race this lost the first time: BullMQ keeps an entry for an hour and
    // Redis survives a restart, so the crashed run's entry is still there when
    // the worker reconnects and is picked up before the scheduler's first
    // tick. The job then runs unadmitted — no lease, and for a pooled tool no
    // account, which is precisely how a retried Kaggle job failed with "no
    // Kaggle account was available".
    const jobId = await makeRunningJob(new Date(Date.now() - 60_000));
    const removed: string[] = [];

    await recoverOrphanedJobs(prisma, redis as Redis, {
      remove: async (id: string) => {
        removed.push(id);
      },
    });

    expect(removed).toEqual([jobId]);
  });

  it('leaves a job admitted with no resources alone while it waits in the queue for a slot', async () => {
    // Every worker slot held by a long render: such a job has no lease to show
    // it is alive, and was reclaimed every sweep and never ran (nova, 2026-10-03).
    const waiting = await prisma.job.create({ data: { toolId: TOOL_ID, status: 'RESERVED', input: {}, attempts: 0 } });
    const lost = await prisma.job.create({ data: { toolId: TOOL_ID, status: 'RESERVED', input: {}, attempts: 0 } });
    created.push(waiting.id, lost.id);
    const states: Record<string, string> = { [waiting.id]: 'waiting', [lost.id]: 'unknown' };

    const result = await recoverOrphanedJobs(prisma, redis as Redis, {
      remove: async () => undefined,
      getJobState: async (id: string) => states[id] ?? 'unknown',
    });

    expect(result.retriedJobs).toBe(1);
    expect((await prisma.job.findUniqueOrThrow({ where: { id: waiting.id } })).status).toBe('RESERVED');
    expect((await prisma.job.findUniqueOrThrow({ where: { id: lost.id } })).status).toBe('QUEUED');
  });

  it('retries a job whose worker died — no live lease, expired mirror', async () => {
    // Losing a worker is the textbook transient failure: the work was never
    // shown to be wrong. Failing it outright made every deploy, crash or
    // watch-reload discard in-flight work, which for a Kaggle node is up to
    // ninety minutes of GPU quota against a weekly allowance.
    const jobId = await makeRunningJob(new Date(Date.now() - 60_000));

    const result = await recoverOrphanedJobs(prisma, redis as Redis);

    expect(result.retriedJobs).toBe(1);
    expect(result.failedJobs).toBe(0);

    const job = await prisma.job.findUnique({ where: { id: jobId } });
    // Back to QUEUED, not onto the queue: the retry is admitted through the
    // scheduler like any other job rather than jumping the ones waiting.
    expect(job?.status).toBe('QUEUED');
    expect(job?.startedAt).toBeNull();
    expect(job?.blockedReason).toMatch(/retrying/i);
  });

  it('keeps the tool’s checkpoint through the retry, and says the work will be resumed', async () => {
    // The job had already handed a render to the gateway and saved its id.
    // Requeueing must not wipe that — it is what lets the retry collect the
    // render instead of paying for it again (docs/adr/0023).
    const jobId = await makeRunningJob(new Date(Date.now() - 60_000));
    const checkpoint = { wrapper: 'flow', path: '/v1/video', gatewayJobId: 'gw-1' };
    await prisma.job.update({ where: { id: jobId }, data: { checkpoint } });

    await recoverOrphanedJobs(prisma, redis as Redis);

    const job = await prisma.job.findUnique({ where: { id: jobId }, include: { events: true } });
    expect(job?.status).toBe('QUEUED');
    expect(job?.checkpoint).toEqual(checkpoint);
    expect(job?.events.map((event) => event.message).join('\n')).toMatch(/will be resumed, not re-run/);
  });

  it('gives the attempt back, because a reclaimed attempt was never spent', async () => {
    // Same reasoning as an outage park (ADR 0028): the job was not shown to
    // be wrong, a worker went away. A deploy in the middle of a long render
    // used to eat a third of a tool's budget.
    const jobId = await makeRunningJob(new Date(Date.now() - 60_000), 2);

    await recoverOrphanedJobs(prisma, redis as Redis);

    const job = await prisma.job.findUnique({ where: { id: jobId }, include: { events: true } });
    expect(job?.attempts).toBe(1);
    expect((job?.metadata as { reclaims?: number })?.reclaims).toBe(1);
    expect(job?.events.map((event) => event.message).join('\n')).toMatch(/attempt was given back/);
  });

  it('stops giving it back once a job has killed a worker as often as it has attempts', async () => {
    // Otherwise a job that kills every worker it touches runs for ever: the
    // give-back would return each attempt as fast as the sweep spends it.
    const jobId = await makeRunningJob(new Date(Date.now() - 60_000), 2);
    await prisma.job.update({ where: { id: jobId }, data: { metadata: { reclaims: 99 } } });

    await recoverOrphanedJobs(prisma, redis as Redis);

    const job = await prisma.job.findUnique({ where: { id: jobId } });
    expect(job?.attempts).toBe(2);
    expect((job?.metadata as { reclaims?: number })?.reclaims).toBe(99);
  });

  it('gives up once the tool’s attempt budget is spent', async () => {
    // A job that repeatedly kills its worker is a job that kills workers.
    // Retrying it forever would take the lab down with it.
    const jobId = await makeRunningJob(new Date(Date.now() - 60_000), 99);

    const result = await recoverOrphanedJobs(prisma, redis as Redis);

    expect(result.failedJobs).toBe(1);
    expect(result.retriedJobs).toBe(0);
    expect((await prisma.job.findUnique({ where: { id: jobId } }))?.status).toBe('FAILED');
  });
});

describe('a queue delivery that skipped admission', () => {
  it('is sent back for a pooled tool with no lease, and run for anything else', async () => {
    // The worker replaced mid-render came back to find the stalled entry
    // waiting in BullMQ; it ran on attempt 2 with no lease and no account
    // and failed on "No AI gateway was available". The orphan sweep never
    // saw it: the row was not RUNNING when the sweep ran.
    const { deliveredUnadmitted } = await import('./processor.js');
    expect(deliveredUnadmitted('api-wrapper', null)).toBe(true);
    expect(deliveredUnadmitted('antigravity', undefined)).toBe(true);
    // Admitted normally: reserve first, enqueue after, so a lease is there.
    expect(deliveredUnadmitted('api-wrapper', { jobId: 'j', poolCredentialId: 'c' })).toBe(false);
    // An unpooled tool reserved nothing the ledger is counting and needs no account.
    expect(deliveredUnadmitted(null, null)).toBe(false);
    expect(deliveredUnadmitted(undefined, null)).toBe(false);
  });
});
