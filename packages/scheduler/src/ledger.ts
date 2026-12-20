import type { Redis } from 'ioredis';
import type { ResourceCapacity, ResourceUsage, ToolResources } from '@homelab/shared';
import { EMPTY_USAGE, poolKeyOf } from '@homelab/shared';

/**
 * The reservation ledger.
 *
 * Checking free VRAM and then starting a process is two operations, and two
 * workers can interleave between them — both see 16 GB free, both start, both
 * crash. The fix is that reading the ledger, comparing against the budget, and
 * writing the new lease happen inside one Redis script, which Redis runs to
 * completion without interleaving (§13, docs/resource-scheduler.md).
 */

export const LEDGER_KEY = 'homelab:resources:leases';

/**
 * Leases expire. A worker killed mid-job cannot release its own reservation,
 * and VRAM that is never handed back is a lab that stops scheduling. The
 * worker heartbeats while it runs, so only a genuinely dead worker expires.
 */
export const DEFAULT_LEASE_TTL_MS = 120_000;

export interface Lease {
  jobId: string;
  toolId: string;
  cpuCores: number;
  memoryMb: number;
  vramMb: number;
  gpu: boolean;
  acquiredAt: number;
  expiresAt: number;
  /** The pool key (`pool` or `pool:lane`) this lease drew a slot from, and which member it was given. */
  pool?: string | null;
  poolCredentialId?: string | null;
}

/**
 * One member of a worker pool: a credential, and how many jobs may run against
 * it at once.
 *
 * The scheduler passes the whole membership on every reserve rather than
 * caching it, because a credential can be added, disabled or deleted in
 * Settings while the lab is running, and a cached roster would keep handing
 * out an account that no longer exists.
 */
export interface PoolMember {
  credentialId: string;
  slots: number;
}

export type ReserveResult =
  | { ok: true; lease: Lease }
  | { ok: false; reason: string; available: ResourceUsage };

/**
 * KEYS[1] ledger hash · ARGV: jobId, toolId, cpu, memoryMb, vramMb, gpu,
 * now(ms), ttl(ms), capacity cpu/memory/vram/gpuSlots, pool name (or ''),
 * pool membership as JSON.
 *
 * Expired leases are swept in the same pass, so a dead worker's claim never
 * blocks a live one and no separate reaper has to run.
 *
 * **Choosing the pool member happens here, not in the caller.** Picking a free
 * credential and then writing the lease as two operations is the identical
 * race this whole script exists to prevent: two admissions would each read
 * "account A is idle" and both hand it the same notebook slug, and with a
 * stable kernel per kind the second push overwrites the first.
 */
const RESERVE_SCRIPT = `
local ledger = KEYS[1]
local jobId, toolId = ARGV[1], ARGV[2]
local needCpu, needMem, needVram = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
local needGpu = ARGV[6] == '1'
local now, ttl = tonumber(ARGV[7]), tonumber(ARGV[8])
local capCpu, capMem, capVram, capGpu =
  tonumber(ARGV[9]), tonumber(ARGV[10]), tonumber(ARGV[11]), tonumber(ARGV[12])
local pool = ARGV[13]
local members = cjson.decode(ARGV[14])

local entries = redis.call('HGETALL', ledger)
local usedCpu, usedMem, usedVram, usedGpu = 0, 0, 0, 0
-- How many live leases each pool credential already holds.
local usedByCredential = {}

for i = 1, #entries, 2 do
  local field, raw = entries[i], entries[i + 1]
  local lease = cjson.decode(raw)
  if lease.expiresAt < now then
    redis.call('HDEL', ledger, field)
  elseif field == jobId then
    -- Re-reserving the same job is idempotent: return the existing lease so a
    -- retried admission does not double-count its own claim, and so it keeps
    -- the pool member it was already given.
    return cjson.encode({ ok = true, lease = lease, existing = true })
  else
    usedCpu = usedCpu + (lease.cpuCores or 0)
    usedMem = usedMem + (lease.memoryMb or 0)
    usedVram = usedVram + (lease.vramMb or 0)
    if lease.gpu then usedGpu = usedGpu + 1 end
    if lease.poolCredentialId then
      -- Counted per (pool key, credential): a lane is its own pool, so one
      -- gateway credential holding a Flow lease still has its Gemini slots.
      local slot = (lease.pool or '') .. '|' .. lease.poolCredentialId
      usedByCredential[slot] = (usedByCredential[slot] or 0) + 1
    end
  end
end

local freeCpu, freeMem, freeVram, freeGpu =
  capCpu - usedCpu, capMem - usedMem, capVram - usedVram, capGpu - usedGpu

-- The pool is checked first: a job waiting on a busy account is not waiting on
-- this machine's VRAM, and saying so would send an operator to the wrong page.
local chosen = nil
local freeSlots = 0
if pool ~= '' then
  for i = 1, #members do
    local member = members[i]
    local inUse = usedByCredential[pool .. '|' .. member.credentialId] or 0
    local spare = member.slots - inUse
    if spare > 0 then
      freeSlots = freeSlots + spare
      if not chosen then chosen = member.credentialId end
    end
  end
  if not chosen then
    return cjson.encode({
      ok = false, reason = 'pool',
      available = { cpuCores = freeCpu, memoryMb = freeMem, vramMb = freeVram, gpuSlots = freeGpu },
    })
  end
end

local blocked = nil
if needGpu and freeGpu < 1 then blocked = 'gpu'
elseif needVram > freeVram then blocked = 'vram'
elseif needMem > freeMem then blocked = 'memory'
elseif needCpu > freeCpu then blocked = 'cpu' end

if blocked then
  return cjson.encode({
    ok = false, reason = blocked,
    available = { cpuCores = freeCpu, memoryMb = freeMem, vramMb = freeVram, gpuSlots = freeGpu },
  })
end

local lease = {
  jobId = jobId, toolId = toolId,
  cpuCores = needCpu, memoryMb = needMem, vramMb = needVram, gpu = needGpu,
  acquiredAt = now, expiresAt = now + ttl,
}
if chosen then
  lease.pool = pool
  lease.poolCredentialId = chosen
end
redis.call('HSET', ledger, jobId, cjson.encode(lease))
return cjson.encode({ ok = true, lease = lease })
`;

const HEARTBEAT_SCRIPT = `
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return 0 end
local lease = cjson.decode(raw)
lease.expiresAt = tonumber(ARGV[2]) + tonumber(ARGV[3])
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(lease))
return lease.expiresAt
`;

export interface ResourceLedgerOptions {
  leaseTtlMs?: number;
  key?: string;
}

export class ResourceLedger {
  private readonly key: string;
  private readonly leaseTtlMs: number;

  constructor(
    private readonly redis: Redis,
    options: ResourceLedgerOptions = {},
  ) {
    this.key = options.key ?? LEDGER_KEY;
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.defineCommands();
  }

  private defineCommands(): void {
    // ioredis compiles these once and uses EVALSHA thereafter.
    this.redis.defineCommand('homelabReserve', { numberOfKeys: 1, lua: RESERVE_SCRIPT });
    this.redis.defineCommand('homelabHeartbeat', { numberOfKeys: 1, lua: HEARTBEAT_SCRIPT });
  }

  /**
   * Atomically claims resources for a job, or reports what is short.
   *
   * Reserving for a job that already holds a lease returns that lease
   * unchanged, so a duplicated admission cannot double-charge the budget — and
   * so a re-admitted job keeps the pool member it was already given.
   *
   * `poolMembers` is the live membership of `need.pool`, read fresh by the
   * caller on every round. Passing it in rather than caching it means a
   * credential added, disabled or deleted in Settings takes effect on the next
   * tick.
   */
  async reserve(
    jobId: string,
    toolId: string,
    need: ToolResources,
    capacity: ResourceCapacity,
    poolMembers: readonly PoolMember[] = [],
  ): Promise<ReserveResult> {
    const raw = (await (
      this.redis as unknown as {
        homelabReserve(
          key: string,
          ...args: (string | number)[]
        ): Promise<string>;
      }
    ).homelabReserve(
      this.key,
      jobId,
      toolId,
      need.cpuCores,
      need.memoryMb,
      need.vramMb,
      need.gpu ? '1' : '0',
      Date.now(),
      this.leaseTtlMs,
      capacity.cpuCores,
      capacity.memoryMb,
      capacity.vramMb,
      capacity.gpuSlots,
      poolKeyOf(need) ?? '',
      JSON.stringify(poolMembers),
    )) as string;

    const parsed = JSON.parse(raw) as
      | { ok: true; lease: Lease }
      | { ok: false; reason: string; available: ResourceUsage };

    if (parsed.ok) return { ok: true, lease: parsed.lease };
    return {
      ok: false,
      reason: parsed.reason,
      available: { ...EMPTY_USAGE, ...parsed.available },
    };
  }

  /** One job's live lease, or null. The worker reads its pool assignment here. */
  async lease(jobId: string): Promise<Lease | null> {
    const raw = await this.redis.hget(this.key, jobId);
    if (raw === null) return null;
    const parsed = safeParse(raw);
    return parsed && parsed.expiresAt >= Date.now() ? parsed : null;
  }

  /** Hands resources back. Safe to call twice, and safe for a job with no lease. */
  async release(jobId: string): Promise<boolean> {
    const removed = await this.redis.hdel(this.key, jobId);
    return removed > 0;
  }

  /**
   * Extends a live lease. The worker calls this while a long tool runs.
   *
   * Returns the new expiry rather than a bare success, because the caller has
   * a durable mirror of this lease to keep in step and cannot otherwise know
   * the TTL this ledger was built with. Null means no such lease.
   */
  async heartbeat(jobId: string): Promise<number | null> {
    const result = await (
      this.redis as unknown as {
        homelabHeartbeat(key: string, ...args: (string | number)[]): Promise<number>;
      }
    ).homelabHeartbeat(this.key, jobId, Date.now(), this.leaseTtlMs);
    return result > 0 ? result : null;
  }

  /** Every live lease, expired ones filtered out. */
  async leases(): Promise<Lease[]> {
    const entries = await this.redis.hgetall(this.key);
    const now = Date.now();

    return Object.values(entries)
      .map((raw) => safeParse(raw))
      .filter((lease): lease is Lease => lease !== null && lease.expiresAt >= now);
  }

  /** What the ledger believes is currently spent. */
  async reserved(): Promise<ResourceUsage> {
    const leases = await this.leases();
    return leases.reduce<ResourceUsage>(
      (total, lease) => ({
        cpuCores: total.cpuCores + lease.cpuCores,
        memoryMb: total.memoryMb + lease.memoryMb,
        vramMb: total.vramMb + lease.vramMb,
        gpuSlots: total.gpuSlots + (lease.gpu ? 1 : 0),
      }),
      { ...EMPTY_USAGE },
    );
  }

  /** Drops every lease. Used by tests and by an operator recovering the lab. */
  async reset(): Promise<void> {
    await this.redis.del(this.key);
  }
}

function safeParse(raw: string): Lease | null {
  try {
    return JSON.parse(raw) as Lease;
  } catch {
    return null;
  }
}
