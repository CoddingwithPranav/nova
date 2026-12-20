import { poolKeyOf, splitPoolKey } from '@homelab/shared';
import type { ResourceCapacity, ResourceUsage, ToolResources } from '@homelab/shared';

/** `api-wrapper:flow` reads as "api-wrapper/flow" in a reason an operator sees. */
export function describePool(key: string): string {
  const { pool, lane } = splitPoolKey(key);
  return lane ? `${pool}/${lane}` : pool;
}

/**
 * Which queued jobs may start right now.
 *
 * Pure and synchronous: given a budget, what is already reserved, and who is
 * waiting, decide who runs. Keeping the decision separate from the Redis
 * bookkeeping is what makes §16's worked example a unit test rather than an
 * integration test (docs/resource-scheduler.md).
 */

export interface Candidate {
  jobId: string;
  toolId: string;
  /** 1 (highest) … 10 (lowest). Matches the Job.priority column. */
  priority: number;
  /** How long this job has been waiting, in ms. Drives anti-starvation. */
  waitingMs: number;
  resources: ToolResources;
}

export interface AdmissionDecision {
  jobId: string;
  admitted: boolean;
  /** Human-readable, shown verbatim in the dashboard. Null when admitted. */
  reason: string | null;
  /**
   * True when waiting cannot help — the request exceeds the whole budget. The
   * caller fails these outright rather than queueing them forever, because a
   * job that can never start is indistinguishable from a scheduler bug.
   */
  permanent: boolean;
}

export interface AdmissionPlan {
  admit: Candidate[];
  decisions: AdmissionDecision[];
}

/**
 * A named pool of remote workers, as the planner sees it.
 *
 * `total` is the sum of `poolSlots` over the credentials of that type;
 * `inUse` is how many live leases already hold one. Both come from the caller,
 * because one is a database read and the other a ledger read, and the planner
 * stays pure.
 */
export interface PoolState {
  total: number;
  inUse: number;
}

/**
 * A job's priority improves by one step for every full interval it waits, to a
 * floor of 1. Ten minutes means a LOW (10) job overtakes a stream of NORMAL
 * (5) work within an hour and a half — slow enough that priorities still mean
 * something, fast enough that nothing waits forever (§17).
 */
export const AGING_INTERVAL_MS = 10 * 60_000;

export function effectivePriority(candidate: Candidate): number {
  const steps = Math.floor(Math.max(0, candidate.waitingMs) / AGING_INTERVAL_MS);
  return Math.max(1, candidate.priority - steps);
}

export function sumUsage(resources: readonly ToolResources[]): ResourceUsage {
  return resources.reduce<ResourceUsage>(
    (total, entry) => ({
      cpuCores: total.cpuCores + entry.cpuCores,
      memoryMb: total.memoryMb + entry.memoryMb,
      vramMb: total.vramMb + entry.vramMb,
      gpuSlots: total.gpuSlots + (entry.gpu ? 1 : 0),
    }),
    { cpuCores: 0, memoryMb: 0, vramMb: 0, gpuSlots: 0 },
  );
}

export function availableFrom(
  capacity: ResourceCapacity,
  reserved: ResourceUsage,
): ResourceUsage {
  return {
    cpuCores: Math.max(0, capacity.cpuCores - reserved.cpuCores),
    memoryMb: Math.max(0, capacity.memoryMb - reserved.memoryMb),
    vramMb: Math.max(0, capacity.vramMb - reserved.vramMb),
    gpuSlots: Math.max(0, capacity.gpuSlots - reserved.gpuSlots),
  };
}

/**
 * Why a job cannot start, or null if it can. The dimension named is the one
 * that is actually short, so the dashboard can say "waiting for 8000 MB VRAM"
 * rather than "waiting for resources".
 */
export function shortfall(
  need: ToolResources,
  available: ResourceUsage,
): string | null {
  if (need.gpu && available.gpuSlots < 1) return 'waiting for a free GPU slot';
  if (need.vramMb > available.vramMb) {
    return `waiting for ${format(need.vramMb)} MB VRAM (${format(available.vramMb)} MB free)`;
  }
  if (need.memoryMb > available.memoryMb) {
    return `waiting for ${format(need.memoryMb)} MB RAM (${format(available.memoryMb)} MB free)`;
  }
  if (need.cpuCores > available.cpuCores) {
    return `waiting for ${need.cpuCores} CPU cores (${round(available.cpuCores)} free)`;
  }
  return null;
}

/**
 * A request that can never be satisfied, however long it waits. Returned as a
 * hard failure rather than a wait, because queueing it forever would look
 * identical to a scheduler bug.
 */
export function exceedsCapacity(
  need: ToolResources,
  capacity: ResourceCapacity,
): string | null {
  if (need.gpu && capacity.gpuSlots < 1) return 'this lab has no GPU configured';
  if (need.vramMb > capacity.vramMb) {
    return `needs ${format(need.vramMb)} MB VRAM but the lab budget is ${format(capacity.vramMb)} MB`;
  }
  if (need.memoryMb > capacity.memoryMb) {
    return `needs ${format(need.memoryMb)} MB RAM but the lab budget is ${format(capacity.memoryMb)} MB`;
  }
  if (need.cpuCores > capacity.cpuCores) {
    return `needs ${need.cpuCores} CPU cores but the lab budget is ${capacity.cpuCores}`;
  }
  return null;
}

/**
 * Decides the whole admission round at once.
 *
 * Candidates are considered in effective-priority order, oldest first within a
 * priority. Once a candidate cannot fit, its shortfall is **held back** from
 * everything behind it: without that, a steady trickle of small jobs would
 * consume each release and a large job would never accumulate enough headroom
 * to start. Smaller jobs still overtake a blocked one when they fit in what is
 * left *after* the reservation, so the machine is not left idle either (§16).
 */
export function planAdmission(
  capacity: ResourceCapacity,
  reserved: ResourceUsage,
  candidates: readonly Candidate[],
  /**
   * How many leases each tool already holds, by tool id.
   *
   * Supplied by the caller from the ledger rather than derived from
   * `reserved`, which is an aggregate and cannot say who holds what. Absent in
   * tests that do not exercise a cap, hence the default.
   */
  leasesByTool: ReadonlyMap<string, number> = new Map(),
  /**
   * The state of every named worker pool, keyed by pool name.
   *
   * A pool the map does not mention has no configured members, which is a
   * different failure from a busy one and gets a different message: "no Kaggle
   * account is configured" is a thing an operator can fix, "both accounts are
   * busy" is a thing they wait for.
   */
  pools: ReadonlyMap<string, PoolState> = new Map(),
): AdmissionPlan {
  const queue = [...candidates].sort(
    (a, b) => effectivePriority(a) - effectivePriority(b) || b.waitingMs - a.waitingMs,
  );

  let available = availableFrom(capacity, reserved);
  // Counts the caps as this round admits, so two candidates for the same
  // one-at-a-time tool cannot both be admitted in a single pass.
  const running = new Map(leasesByTool);
  // Counts pool slots as this round admits, so two candidates for a one-slot
  // pool cannot both be admitted in a single pass — the ledger would catch the
  // second, but only after the plan had promised it.
  const poolInUse = new Map<string, number>();
  for (const [name, state] of pools) poolInUse.set(name, state.inUse);
  const admit: Candidate[] = [];
  const decisions: AdmissionDecision[] = [];
  /** Set aside for the highest-priority job that could not start. */
  let heldBack: ToolResources | null = null;

  for (const candidate of queue) {
    const impossible = exceedsCapacity(candidate.resources, capacity);
    if (impossible) {
      decisions.push({
        jobId: candidate.jobId,
        admitted: false,
        reason: impossible,
        permanent: true,
      });
      continue;
    }

    // Checked before the resource arithmetic: a capped tool is blocked by its
    // own peers, not by the machine, and reporting a VRAM shortfall for it
    // would send an operator looking in the wrong place.
    const cap = candidate.resources.concurrency;
    const inFlight = running.get(candidate.toolId) ?? 0;
    if (cap > 0 && inFlight >= cap) {
      decisions.push({
        jobId: candidate.jobId,
        admitted: false,
        reason:
          cap === 1
            ? 'another run of this tool is already in progress'
            : `${cap} runs of this tool are already in progress`,
        permanent: false,
      });
      continue;
    }

    // Like the concurrency cap, checked before the resource arithmetic: a job
    // waiting on a busy remote account is not waiting on this machine, and a
    // VRAM shortfall would send the operator to the wrong page.
    // Truthiness, not `!== null`: a resources object that has been through
    // JSON, or built by code predating pools, carries `undefined` here, and
    // treating that as a pool named "undefined" blocks every job in the lab.
    const pool = poolKeyOf(candidate.resources);
    if (pool) {
      const state = pools.get(pool);
      if (!state || state.total === 0) {
        decisions.push({
          jobId: candidate.jobId,
          admitted: false,
          reason: `no ${describePool(pool)} worker is configured — add a credential in Settings and give it at least one slot`,
          permanent: false,
        });
        continue;
      }
      const used = poolInUse.get(pool) ?? 0;
      if (used >= state.total) {
        decisions.push({
          jobId: candidate.jobId,
          admitted: false,
          reason:
            state.total === 1
              ? `the ${describePool(pool)} worker is busy`
              : `all ${state.total} ${describePool(pool)} workers are busy`,
          permanent: false,
        });
        continue;
      }
    }

    const budget = heldBack ? subtract(available, heldBack) : available;
    const blocked = shortfall(candidate.resources, budget);

    if (blocked) {
      decisions.push({
        jobId: candidate.jobId,
        admitted: false,
        reason: blocked,
        permanent: false,
      });
      // Only the first blocked job earns a hold; holding for every blocked job
      // would idle the machine behind a queue it can never clear.
      heldBack ??= candidate.resources;
      continue;
    }

    admit.push(candidate);
    decisions.push({ jobId: candidate.jobId, admitted: true, reason: null, permanent: false });
    available = subtract(available, candidate.resources);
    if (cap > 0) running.set(candidate.toolId, inFlight + 1);
    if (pool) poolInUse.set(pool, (poolInUse.get(pool) ?? 0) + 1);
  }

  return { admit, decisions };
}

function subtract(available: ResourceUsage, need: ToolResources): ResourceUsage {
  return {
    cpuCores: Math.max(0, available.cpuCores - need.cpuCores),
    memoryMb: Math.max(0, available.memoryMb - need.memoryMb),
    vramMb: Math.max(0, available.vramMb - need.vramMb),
    gpuSlots: Math.max(0, available.gpuSlots - (need.gpu ? 1 : 0)),
  };
}

function format(mb: number): string {
  return Math.round(mb).toLocaleString('en-US');
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
