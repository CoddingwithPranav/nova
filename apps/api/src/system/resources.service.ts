import { Injectable } from '@nestjs/common';
import { loadCapacity, availableFrom } from '@homelab/scheduler';
import type { PrismaClient } from '@homelab/db';
import { toolRegistry } from '@homelab/tool-registry';
import { resolveToolManifest } from '@homelab/tool-sdk';
import {
  credentialTypeSpec,
  laneSlotsFor,
  splitPoolKey,
  type ResourceStateDto,
  type WorkerPoolDto,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { QueueService } from '../queue/queue.service.js';
import { SystemService } from './system.service.js';

/**
 * What the scheduler believes, next to what the machine reports.
 *
 * Showing both is the point. The budget is what admission actually uses; the
 * observed reading is how you notice that something outside the lab is eating
 * the GPU, or that a tool's declared VRAM is badly wrong
 * (docs/monitoring.md).
 */
@Injectable()
export class ResourcesService {
  private readonly capacity = loadCapacity();

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly system: SystemService,
  ) {}

  private get db(): PrismaClient {
    return this.prisma.client;
  }

  /**
   * The worker pools, as the System page shows them.
   *
   * Assembled rather than stored. A worker is a credential with slots; whether
   * it is busy is a live lease; whether it is broken is its own last
   * connection test. Writing any of that into a `Worker` table would create a
   * second copy of a fact that already exists — and it would be the copy that
   * is wrong the moment a worker dies without saying so (docs/adr/0018).
   */
  async workers(): Promise<WorkerPoolDto[]> {
    // Which pools exist is a property of the registered tools, not a list: a
    // tool declaring `pool: 'x'` is what brings pool x into being — and a
    // laned tool brings `x:lane` into being. A tool whose lane depends on its
    // input (an image node with a provider dropdown) may land in any lane the
    // type declares, so it is listed under each of them.
    const toolsByKey = new Map<string, string[]>();
    for (const tool of toolRegistry.list()) {
      const resources = resolveToolManifest(tool).resources;
      if (!resources.pool) continue;
      const declaredLanes = credentialTypeSpec(resources.pool)?.lanes ?? [];
      const keys = resources.lane
        ? [`${resources.pool}:${resources.lane}`]
        : tool.laneFor && declaredLanes.length > 0
          ? declaredLanes.map((lane) => `${resources.pool}:${lane.name}`)
          : [resources.pool];
      for (const key of keys) {
        toolsByKey.set(key, [...(toolsByKey.get(key) ?? []), tool.id]);
      }
    }
    if (toolsByKey.size === 0) return [];

    const keys = [...toolsByKey.keys()].sort();
    const types = [...new Set(keys.map((key) => splitPoolKey(key).pool))];
    const [credentials, leases, blocked] = await Promise.all([
      this.db.credential.findMany({
        where: { type: { in: types } },
        orderBy: { createdAt: 'asc' },
      }),
      this.queue.ledger.leases(),
      this.db.job.groupBy({
        by: ['toolId'],
        where: { status: 'QUEUED', blockedReason: { contains: 'worker' } },
        _count: { _all: true },
      }),
    ]);

    // Per (pool key, credential): a gateway credential's Flow lease is not a
    // Gemini lease. A lease from before lanes existed carries the bare type,
    // and is counted under it.
    const leasesBySlot = new Map<string, string[]>();
    for (const lease of leases) {
      if (!lease.poolCredentialId) continue;
      const slot = `${lease.pool ?? ''}|${lease.poolCredentialId}`;
      leasesBySlot.set(slot, [...(leasesBySlot.get(slot) ?? []), lease.jobId]);
    }

    return keys.map((key) => {
      const { pool, lane } = splitPoolKey(key);
      const toolIds = toolsByKey.get(key) ?? [];
      const spec = credentialTypeSpec(pool);
      const laneLabel = spec?.lanes.find((entry) => entry.name === lane)?.label ?? lane;
      const workers = credentials
        .filter((row) => row.type === pool)
        .map((row) => {
          const jobIds = leasesBySlot.get(`${key}|${row.id}`) ?? [];
          const slots = laneSlotsFor(row, lane);
          return {
            id: row.id,
            name: row.name,
            pool: key,
            provider: spec?.label ?? pool,
            // Order matters: a worker with no slots is out of service by the
            // operator's choice, which is not the same as one that is broken,
            // and neither is the same as one that is merely busy.
            status: statusOf(slots, jobIds.length, row.status),
            slots,
            inUse: jobIds.length,
            jobIds,
            lastError: row.lastTestError,
            lastTestedAt: row.lastTestedAt?.toISOString() ?? null,
          };
        });

      return {
        pool: key,
        ...(lane ? { lane, laneLabel: laneLabel ?? lane } : {}),
        toolIds,
        slots: workers.reduce((sum, worker) => sum + worker.slots, 0),
        inUse: workers.reduce((sum, worker) => sum + worker.inUse, 0),
        workers,
        queued: blocked
          .filter((row) => toolIds.includes(row.toolId))
          .reduce((sum, row) => sum + row._count._all, 0),
      };
    });
  }

  async state(): Promise<ResourceStateDto> {
    const [leases, blockedRows, metrics] = await Promise.all([
      this.queue.ledger.leases(),
      this.db.job.findMany({
        where: { status: 'QUEUED', blockedReason: { not: null } },
        orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
        take: 50,
      }),
      this.system.current().catch(() => null),
    ]);

    const reserved = leases.reduce(
      (total, lease) => ({
        cpuCores: total.cpuCores + lease.cpuCores,
        memoryMb: total.memoryMb + lease.memoryMb,
        vramMb: total.vramMb + lease.vramMb,
        gpuSlots: total.gpuSlots + (lease.gpu ? 1 : 0),
      }),
      { cpuCores: 0, memoryMb: 0, vramMb: 0, gpuSlots: 0 },
    );

    const now = Date.now();
    const gpu = metrics?.gpus[0] ?? null;

    return {
      capacity: this.capacity,
      reserved,
      available: availableFrom(this.capacity, reserved),
      leases: leases.map((lease) => ({
        jobId: lease.jobId,
        toolId: lease.toolId,
        cpuCores: lease.cpuCores,
        memoryMb: lease.memoryMb,
        vramMb: lease.vramMb,
        gpu: lease.gpu,
        acquiredAt: new Date(lease.acquiredAt).toISOString(),
        expiresAt: new Date(lease.expiresAt).toISOString(),
      })),
      blocked: blockedRows.map((job) => ({
        jobId: job.id,
        toolId: job.toolId,
        priority: job.priority,
        waitingMs: Math.max(0, now - job.createdAt.getTime()),
        reason: job.blockedReason ?? 'waiting',
      })),
      observed: metrics
        ? {
            vramUsedMb: gpu?.memoryUsedMb ?? 0,
            vramTotalMb: gpu?.memoryTotalMb ?? 0,
            memoryUsedMb: Math.round(metrics.memory.usedBytes / 1024 / 1024),
            memoryTotalMb: Math.round(metrics.memory.totalBytes / 1024 / 1024),
            cpuPercent: metrics.cpu.usagePercent,
          }
        : null,
    };
  }

  /** Queue depth alongside the resource picture — both answer "why is it not running?". */
  async queueDepth(): Promise<Record<string, number>> {
    return this.queue.counts().catch(() => ({}));
  }
}

/**
 * A worker's state, from the three facts that can be known about it.
 *
 * `offline` is deliberate operator intent — zero slots takes an account out of
 * rotation without deleting it, which is what you want while one is rate
 * limited. `error` is the credential's own last test failing. Neither is
 * inferred from a job failure: a notebook that raised is the notebook's fault,
 * not the account's, and marking an account broken over it would take a
 * working worker out of service.
 */
function statusOf(
  slots: number,
  inUse: number,
  credentialStatus: 'UNTESTED' | 'OK' | 'FAILED',
): 'idle' | 'busy' | 'error' | 'offline' {
  if (slots === 0) return 'offline';
  if (credentialStatus === 'FAILED') return 'error';
  return inUse > 0 ? 'busy' : 'idle';
}
