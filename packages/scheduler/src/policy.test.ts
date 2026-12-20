import { describe, expect, it } from 'vitest';
import type { ResourceCapacity, ToolResources } from '@homelab/shared';
import {
  AGING_INTERVAL_MS,
  availableFrom,
  effectivePriority,
  planAdmission,
  shortfall,
  sumUsage,
  type Candidate,
} from './policy.js';

/** The §16 machine: 16 GB VRAM, plenty of everything else. */
const LAB: ResourceCapacity = {
  cpuCores: 16,
  memoryMb: 64_000,
  vramMb: 16_000,
  gpuSlots: 4,
  source: 'configured',
};

const NOTHING_RESERVED = { cpuCores: 0, memoryMb: 0, vramMb: 0, gpuSlots: 0 };

function gpuJob(vramMb: number): ToolResources {
  return { cpuCores: 2, memoryMb: 4000, gpu: true, vramMb };
}

const FREE: ToolResources = { cpuCores: 0, memoryMb: 0, gpu: false, vramMb: 0 };

function candidate(overrides: Partial<Candidate> & Pick<Candidate, 'jobId'>): Candidate {
  return {
    toolId: 'test',
    priority: 5,
    waitingMs: 0,
    resources: FREE,
    ...overrides,
  };
}

describe('planAdmission — the §16 worked example', () => {
  it('runs the 12 GB job and queues the 8 GB one behind it', () => {
    const plan = planAdmission(LAB, NOTHING_RESERVED, [
      candidate({ jobId: 'A', resources: gpuJob(12_000), waitingMs: 300 }),
      candidate({ jobId: 'B', resources: gpuJob(8_000), waitingMs: 200 }),
      candidate({ jobId: 'C', resources: gpuJob(6_000), waitingMs: 100 }),
    ]);

    expect(plan.admit.map((c) => c.jobId)).toEqual(['A']);
    expect(plan.decisions.find((d) => d.jobId === 'B')?.reason).toContain('VRAM');
  });

  it('admits the 8 GB job once the 12 GB one has finished', () => {
    const plan = planAdmission(LAB, NOTHING_RESERVED, [
      candidate({ jobId: 'B', resources: gpuJob(8_000) }),
    ]);
    expect(plan.admit.map((c) => c.jobId)).toEqual(['B']);
  });

  it('runs two jobs concurrently when both fit — 8 GB + 6 GB in 16 GB', () => {
    const plan = planAdmission(LAB, NOTHING_RESERVED, [
      candidate({ jobId: 'A', resources: gpuJob(8_000), waitingMs: 200 }),
      candidate({ jobId: 'B', resources: gpuJob(6_000), waitingMs: 100 }),
    ]);
    expect(plan.admit.map((c) => c.jobId)).toEqual(['A', 'B']);
  });

  it('respects what is already reserved', () => {
    const reserved = { cpuCores: 2, memoryMb: 4000, vramMb: 12_000, gpuSlots: 1 };
    const plan = planAdmission(LAB, reserved, [
      candidate({ jobId: 'B', resources: gpuJob(8_000) }),
    ]);
    expect(plan.admit).toEqual([]);
    expect(plan.decisions[0]?.reason).toContain('4,000 MB free');
  });
});

describe('planAdmission — priority and fairness', () => {
  it('admits the higher-priority job first when only one fits', () => {
    const plan = planAdmission(LAB, NOTHING_RESERVED, [
      candidate({ jobId: 'low', priority: 9, resources: gpuJob(12_000) }),
      candidate({ jobId: 'high', priority: 1, resources: gpuJob(12_000) }),
    ]);
    expect(plan.admit.map((c) => c.jobId)).toEqual(['high']);
  });

  it('breaks a priority tie in favour of the job that has waited longer', () => {
    const plan = planAdmission(LAB, NOTHING_RESERVED, [
      candidate({ jobId: 'new', waitingMs: 1000, resources: gpuJob(12_000) }),
      candidate({ jobId: 'old', waitingMs: 90_000, resources: gpuJob(12_000) }),
    ]);
    expect(plan.admit.map((c) => c.jobId)).toEqual(['old']);
  });

  it('lets a long-waiting low-priority job overtake a fresh high-priority one', () => {
    const starved = candidate({
      jobId: 'starved',
      priority: 10,
      waitingMs: AGING_INTERVAL_MS * 8,
      resources: gpuJob(12_000),
    });
    const fresh = candidate({ jobId: 'fresh', priority: 4, resources: gpuJob(12_000) });

    expect(effectivePriority(starved)).toBe(2);
    const plan = planAdmission(LAB, NOTHING_RESERVED, [fresh, starved]);
    expect(plan.admit.map((c) => c.jobId)).toEqual(['starved']);
  });

  it('never ages a job past the top priority', () => {
    const ancient = candidate({ jobId: 'x', priority: 5, waitingMs: AGING_INTERVAL_MS * 500 });
    expect(effectivePriority(ancient)).toBe(1);
  });
});

describe('planAdmission — head-of-line protection', () => {
  it('holds capacity for a blocked large job instead of letting small ones consume it', () => {
    // 4 GB free. The 12 GB job cannot start; a 3 GB job could, but admitting a
    // steady stream of them is how a large job starves forever.
    const reserved = { cpuCores: 2, memoryMb: 4000, vramMb: 12_000, gpuSlots: 1 };
    const plan = planAdmission(LAB, reserved, [
      candidate({ jobId: 'big', priority: 3, resources: gpuJob(12_000) }),
      candidate({ jobId: 'small', priority: 5, resources: gpuJob(3_000) }),
    ]);

    expect(plan.admit).toEqual([]);
    expect(plan.decisions.find((d) => d.jobId === 'small')?.reason).toContain('VRAM');
  });

  it('still fills genuinely spare capacity beyond the held-back reservation', () => {
    // 16 GB free, big job wants 12 GB: 4 GB remains, so a 2 GB job may run.
    const plan = planAdmission(LAB, NOTHING_RESERVED, [
      candidate({ jobId: 'big', priority: 3, resources: gpuJob(12_000) }),
      candidate({ jobId: 'small', priority: 5, resources: gpuJob(2_000) }),
    ]);
    expect(plan.admit.map((c) => c.jobId)).toEqual(['big', 'small']);
  });

  it('does not let a second blocked job hold capacity as well', () => {
    const reserved = { cpuCores: 0, memoryMb: 0, vramMb: 10_000, gpuSlots: 1 };
    const plan = planAdmission(LAB, reserved, [
      candidate({ jobId: 'big1', priority: 1, resources: gpuJob(12_000) }),
      candidate({ jobId: 'big2', priority: 2, resources: gpuJob(12_000) }),
      // 6 GB free minus big1's 12 GB hold = nothing; but the hold is capped at
      // one job, so this is measured against the same remainder, not a double one.
      candidate({ jobId: 'small', priority: 3, resources: gpuJob(1_000) }),
    ]);
    expect(plan.admit).toEqual([]);
    expect(plan.decisions).toHaveLength(3);
  });
});

describe('planAdmission — impossible requests', () => {
  it('rejects a job larger than the whole budget rather than queueing it forever', () => {
    const plan = planAdmission(LAB, NOTHING_RESERVED, [
      candidate({ jobId: 'huge', resources: gpuJob(48_000) }),
    ]);
    expect(plan.admit).toEqual([]);
    expect(plan.decisions[0]?.reason).toContain('lab budget is 16,000 MB');
  });

  it('rejects a GPU job on a lab with no GPU', () => {
    const cpuOnly: ResourceCapacity = { ...LAB, vramMb: 0, gpuSlots: 0 };
    const plan = planAdmission(cpuOnly, NOTHING_RESERVED, [
      candidate({ jobId: 'g', resources: gpuJob(1_000) }),
    ]);
    expect(plan.decisions[0]?.reason).toContain('no GPU configured');
  });

  it('does not let an impossible job hold capacity back from the queue', () => {
    const plan = planAdmission(LAB, NOTHING_RESERVED, [
      candidate({ jobId: 'huge', priority: 1, resources: gpuJob(48_000) }),
      candidate({ jobId: 'ok', priority: 5, resources: gpuJob(8_000) }),
    ]);
    expect(plan.admit.map((c) => c.jobId)).toEqual(['ok']);
  });
});

describe('planAdmission — resource-free tools', () => {
  it('admits every tool that reserves nothing, however many', () => {
    const candidates = Array.from({ length: 50 }, (_, i) => candidate({ jobId: `n${i}` }));
    const plan = planAdmission(LAB, NOTHING_RESERVED, candidates);
    expect(plan.admit).toHaveLength(50);
  });

  it('admits a free tool even while a GPU job is blocked', () => {
    const reserved = { cpuCores: 0, memoryMb: 0, vramMb: 12_000, gpuSlots: 1 };
    const plan = planAdmission(LAB, reserved, [
      candidate({ jobId: 'blocked', priority: 1, resources: gpuJob(12_000) }),
      candidate({ jobId: 'weather', priority: 5 }),
    ]);
    expect(plan.admit.map((c) => c.jobId)).toEqual(['weather']);
  });
});

describe('helpers', () => {
  it('sums usage across leases, counting one GPU slot per GPU job', () => {
    expect(sumUsage([gpuJob(8000), gpuJob(4000), FREE])).toEqual({
      cpuCores: 4,
      memoryMb: 8000,
      vramMb: 12_000,
      gpuSlots: 2,
    });
  });

  it('never reports negative availability', () => {
    const over = { cpuCores: 99, memoryMb: 99_000, vramMb: 99_000, gpuSlots: 9 };
    expect(availableFrom(LAB, over)).toEqual({
      cpuCores: 0,
      memoryMb: 0,
      vramMb: 0,
      gpuSlots: 0,
    });
  });

  it('names the dimension that is actually short', () => {
    const available = { cpuCores: 16, memoryMb: 1000, vramMb: 16_000, gpuSlots: 4 };
    expect(shortfall(gpuJob(1000), available)).toContain('RAM');
  });
});

describe('worker pools', () => {
  const pooled = (jobId: string): Candidate => ({
    jobId,
    toolId: 'kaggle.video',
    priority: 5,
    waitingMs: 0,
    resources: { cpuCores: 0, memoryMb: 0, gpu: false, vramMb: 0, concurrency: 0, pool: 'kaggle', lane: null },
  });

  const capacity = {
    cpuCores: 16,
    memoryMb: 48_000,
    vramMb: 16_000,
    gpuSlots: 1,
    source: 'configured' as const,
  };
  const nothingReserved = { cpuCores: 0, memoryMb: 0, vramMb: 0, gpuSlots: 0 };

  it('runs one job and queues the second when one account is configured', () => {
    const plan = planAdmission(
      capacity,
      nothingReserved,
      [pooled('a'), pooled('b')],
      new Map(),
      new Map([['kaggle', { total: 1, inUse: 0 }]]),
    );

    expect(plan.admit.map((entry) => entry.jobId)).toEqual(['a']);
    expect(plan.decisions[1]).toMatchObject({
      jobId: 'b',
      admitted: false,
      reason: 'the kaggle worker is busy',
      permanent: false,
    });
  });

  it('runs two jobs in parallel when two accounts are configured, and queues the third', () => {
    // The whole point of the pool: the scarce thing is the account, not the
    // tool, so adding an account adds a worker.
    const plan = planAdmission(
      capacity,
      nothingReserved,
      [pooled('a'), pooled('b'), pooled('c')],
      new Map(),
      new Map([['kaggle', { total: 2, inUse: 0 }]]),
    );

    expect(plan.admit.map((entry) => entry.jobId)).toEqual(['a', 'b']);
    expect(plan.decisions[2]).toMatchObject({
      jobId: 'c',
      admitted: false,
      reason: 'all 2 kaggle workers are busy',
    });
  });

  it('keys a laned tool under pool:lane and names the lane in the reason', () => {
    const laned = (jobId: string, lane: string): Candidate => ({
      ...pooled(jobId),
      toolId: `apiwrapper.${lane}`,
      resources: { ...pooled(jobId).resources, pool: 'api-wrapper', lane },
    });
    const plan = planAdmission(
      capacity,
      nothingReserved,
      [laned('a', 'flow'), laned('b', 'flow'), laned('c', 'gemini')],
      new Map(),
      new Map([
        ['api-wrapper:flow', { total: 1, inUse: 0 }],
        ['api-wrapper:gemini', { total: 2, inUse: 0 }],
      ]),
    );
    expect(plan.admit.map((entry) => entry.jobId)).toEqual(['a', 'c']);
    expect(plan.decisions[1]).toMatchObject({
      jobId: 'b',
      reason: 'the api-wrapper/flow worker is busy',
    });
  });

  it('counts what is already running against the pool', () => {
    const plan = planAdmission(
      capacity,
      nothingReserved,
      [pooled('a')],
      new Map(),
      new Map([['kaggle', { total: 2, inUse: 2 }]]),
    );
    expect(plan.admit).toEqual([]);
  });

  it('says a pool is unconfigured rather than reporting it busy', () => {
    // Different problems, different sentences: "add a credential" is a thing
    // an operator can do, "wait" is not.
    const plan = planAdmission(capacity, nothingReserved, [pooled('a')], new Map(), new Map());

    expect(plan.admit).toEqual([]);
    expect(plan.decisions[0]?.reason).toMatch(/no kaggle worker is configured/);
    // Not permanent: configuring one fixes it, and failing the job outright
    // would throw away work the operator is about to make runnable.
    expect(plan.decisions[0]?.permanent).toBe(false);
  });

  it('blames the pool, not this machine, when both would block', () => {
    // A Kaggle job claims no local capacity, so a VRAM shortfall would be the
    // wrong page to send someone to.
    const plan = planAdmission(
      { ...capacity, vramMb: 0 },
      nothingReserved,
      [pooled('a')],
      new Map(),
      new Map([['kaggle', { total: 1, inUse: 1 }]]),
    );
    expect(plan.decisions[0]?.reason).toBe('the kaggle worker is busy');
  });

  it('leaves unpooled jobs alone', () => {
    const local: Candidate = {
      jobId: 'local',
      toolId: 'ffmpeg',
      priority: 5,
      waitingMs: 0,
      resources: { cpuCores: 2, memoryMb: 1000, gpu: false, vramMb: 0, concurrency: 0, pool: null, lane: null },
    };
    const plan = planAdmission(capacity, nothingReserved, [local], new Map(), new Map());
    expect(plan.admit.map((entry) => entry.jobId)).toEqual(['local']);
  });
});
