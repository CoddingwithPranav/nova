import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import type { ResourceCapacity, ToolResources } from '@homelab/shared';
import { ResourceLedger } from './ledger.js';

/**
 * The ledger's whole purpose is atomicity, which cannot be demonstrated
 * against a fake. These run against the lab's real Redis and skip cleanly when
 * it is not up, so `pnpm test` works on a fresh checkout.
 */
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6380';
const TEST_KEY = 'homelab:test:resources:leases';

const LAB: ResourceCapacity = {
  cpuCores: 16,
  memoryMb: 64_000,
  vramMb: 16_000,
  gpuSlots: 4,
  source: 'configured',
};

function gpuJob(vramMb: number): ToolResources {
  return { cpuCores: 1, memoryMb: 1000, gpu: true, vramMb };
}

let redis: Redis | null = null;
let reachable = false;

try {
  redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
  await redis.connect();
  reachable = true;
} catch {
  redis?.disconnect();
  redis = null;
}

const describeWithRedis = reachable ? describe : describe.skip;

afterAll(async () => {
  if (!redis) return;
  await redis.del(TEST_KEY).catch(() => undefined);
  redis.disconnect();
});

describeWithRedis('ResourceLedger', () => {
  let ledger: ResourceLedger;

  beforeEach(async () => {
    ledger = new ResourceLedger(redis as Redis, { key: TEST_KEY, leaseTtlMs: 60_000 });
    await ledger.reset();
  });

  it('grants a reservation that fits', async () => {
    const result = await ledger.reserve('job-1', 'video', gpuJob(12_000), LAB);
    expect(result.ok).toBe(true);
    expect(await ledger.reserved()).toMatchObject({ vramMb: 12_000, gpuSlots: 1 });
  });

  it('refuses a reservation that does not fit, naming the dimension', async () => {
    await ledger.reserve('job-1', 'video', gpuJob(12_000), LAB);
    const second = await ledger.reserve('job-2', 'image', gpuJob(8_000), LAB);

    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reason).toBe('vram');
      expect(second.available.vramMb).toBe(4_000);
    }
  });

  it('grants the queued job once the first is released', async () => {
    await ledger.reserve('job-1', 'video', gpuJob(12_000), LAB);
    expect((await ledger.reserve('job-2', 'image', gpuJob(8_000), LAB)).ok).toBe(false);

    await ledger.release('job-1');
    expect((await ledger.reserve('job-2', 'image', gpuJob(8_000), LAB)).ok).toBe(true);
  });

  it('lets two jobs share the budget when both fit', async () => {
    expect((await ledger.reserve('a', 'image', gpuJob(8_000), LAB)).ok).toBe(true);
    expect((await ledger.reserve('b', 'image', gpuJob(6_000), LAB)).ok).toBe(true);
    expect(await ledger.reserved()).toMatchObject({ vramMb: 14_000, gpuSlots: 2 });
  });

  it('enforces the GPU slot count independently of VRAM', async () => {
    const tiny = { cpuCores: 0, memoryMb: 0, gpu: true, vramMb: 100 };
    const oneSlot: ResourceCapacity = { ...LAB, gpuSlots: 1 };

    expect((await ledger.reserve('a', 't', tiny, oneSlot)).ok).toBe(true);
    const second = await ledger.reserve('b', 't', tiny, oneSlot);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe('gpu');
  });

  /**
   * The race §13 describes: many workers deciding at the same instant. If the
   * check and the write were separate commands, more than two would succeed.
   */
  it('admits exactly two of twenty simultaneous 8 GB requests', async () => {
    const attempts = Array.from({ length: 20 }, (_, i) =>
      ledger.reserve(`racer-${i}`, 'image', gpuJob(8_000), LAB),
    );
    const results = await Promise.all(attempts);

    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect((await ledger.reserved()).vramMb).toBe(16_000);
  });

  it('is idempotent for the same job — a repeated admission does not double-charge', async () => {
    await ledger.reserve('job-1', 'video', gpuJob(12_000), LAB);
    const again = await ledger.reserve('job-1', 'video', gpuJob(12_000), LAB);

    expect(again.ok).toBe(true);
    expect((await ledger.reserved()).vramMb).toBe(12_000);
  });

  it('reclaims an expired lease so a dead worker cannot hold the GPU', async () => {
    const shortLived = new ResourceLedger(redis as Redis, { key: TEST_KEY, leaseTtlMs: 1 });
    await shortLived.reserve('zombie', 'video', gpuJob(16_000), LAB);

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await shortLived.leases()).toHaveLength(0);
    expect((await shortLived.reserve('live', 'video', gpuJob(16_000), LAB)).ok).toBe(true);
  });

  it('extends a live lease on heartbeat', async () => {
    await ledger.reserve('job-1', 'video', gpuJob(1_000), LAB);
    const before = (await ledger.leases())[0]?.expiresAt ?? 0;

    await new Promise((resolve) => setTimeout(resolve, 5));
    const renewed = await ledger.heartbeat('job-1');
    expect(renewed).toBeGreaterThan(before);

    const after = (await ledger.leases())[0]?.expiresAt ?? 0;
    expect(after).toBe(renewed);
  });

  it('reports no heartbeat for a job it does not hold', async () => {
    expect(await ledger.heartbeat('never-existed')).toBeNull();
  });

  it('tolerates releasing a job twice', async () => {
    await ledger.reserve('job-1', 'video', gpuJob(1_000), LAB);
    expect(await ledger.release('job-1')).toBe(true);
    expect(await ledger.release('job-1')).toBe(false);
  });

  describe('worker pools', () => {
    /** A Kaggle-shaped job: no local capacity, one slot from a named pool. */
    function pooledJob(): ToolResources {
      return {
        cpuCores: 0,
        memoryMb: 0,
        gpu: false,
        vramMb: 0,
        concurrency: 0,
        pool: 'kaggle',
        lane: null,
      };
    }

    const oneAccount = [{ credentialId: 'cred-a', slots: 1 }];
    const twoAccounts = [
      { credentialId: 'cred-a', slots: 1 },
      { credentialId: 'cred-b', slots: 1 },
    ];

    it('hands the job a specific account', async () => {
      const result = await ledger.reserve('job-1', 'kaggle.video', pooledJob(), LAB, oneAccount);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.lease.pool).toBe('kaggle');
      expect(result.lease.poolCredentialId).toBe('cred-a');
    });

    it('refuses a second job when the only account is taken', async () => {
      await ledger.reserve('job-1', 'kaggle.video', pooledJob(), LAB, oneAccount);
      const second = await ledger.reserve('job-2', 'kaggle.video', pooledJob(), LAB, oneAccount);

      expect(second.ok).toBe(false);
      if (second.ok) return;
      expect(second.reason).toBe('pool');
    });

    it('gives two jobs two different accounts', async () => {
      // The property the whole design exists for. Handing both the same
      // account would have them push versions of the same stable kernel slug
      // over each other — the second overwrites the first and both come back
      // wrong.
      const first = await ledger.reserve('job-1', 'kaggle.video', pooledJob(), LAB, twoAccounts);
      const second = await ledger.reserve('job-2', 'kaggle.video', pooledJob(), LAB, twoAccounts);

      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(first.lease.poolCredentialId).not.toBe(second.lease.poolCredentialId);
      expect(
        [first.lease.poolCredentialId, second.lease.poolCredentialId].sort(),
      ).toEqual(['cred-a', 'cred-b']);
    });

    it('queues the third', async () => {
      await ledger.reserve('job-1', 'kaggle.video', pooledJob(), LAB, twoAccounts);
      await ledger.reserve('job-2', 'kaggle.video', pooledJob(), LAB, twoAccounts);
      const third = await ledger.reserve('job-3', 'kaggle.video', pooledJob(), LAB, twoAccounts);
      expect(third.ok).toBe(false);
    });

    it('counts lanes of one credential separately — a Flow lease leaves the Gemini lane free', async () => {
      // One gateway credential, two lanes. The lane is part of the pool key,
      // and the ledger counts leases per (key, credential), so a Flow render
      // in flight does not block a Gemini track on the same account.
      const flow: ToolResources = { ...pooledJob(), pool: 'api-wrapper', lane: 'flow' };
      const gemini: ToolResources = { ...pooledJob(), pool: 'api-wrapper', lane: 'gemini' };
      const gateway = [{ credentialId: 'gw', slots: 1 }];

      const clip = await ledger.reserve('job-1', 'apiwrapper.flow.text-to-video', flow, LAB, gateway);
      expect(clip.ok).toBe(true);
      if (clip.ok) expect(clip.lease.pool).toBe('api-wrapper:flow');

      const secondClip = await ledger.reserve('job-2', 'apiwrapper.flow.text-to-video', flow, LAB, gateway);
      expect(secondClip.ok).toBe(false);

      const track = await ledger.reserve('job-3', 'apiwrapper.music', gemini, LAB, gateway);
      expect(track.ok).toBe(true);
      if (track.ok) expect(track.lease.poolCredentialId).toBe('gw');
    });

    it('frees the account when the job releases', async () => {
      const first = await ledger.reserve('job-1', 'kaggle.video', pooledJob(), LAB, oneAccount);
      await ledger.release('job-1');

      const second = await ledger.reserve('job-2', 'kaggle.video', pooledJob(), LAB, oneAccount);
      expect(second.ok).toBe(true);
      if (!second.ok || !first.ok) return;
      expect(second.lease.poolCredentialId).toBe(first.lease.poolCredentialId);
    });

    it('honours an account with more than one slot', async () => {
      const roomy = [{ credentialId: 'cred-a', slots: 2 }];
      expect((await ledger.reserve('j1', 'kaggle.video', pooledJob(), LAB, roomy)).ok).toBe(true);
      expect((await ledger.reserve('j2', 'kaggle.video', pooledJob(), LAB, roomy)).ok).toBe(true);
      expect((await ledger.reserve('j3', 'kaggle.video', pooledJob(), LAB, roomy)).ok).toBe(false);
    });

    it('keeps a re-reserved job on the account it already had', async () => {
      // A retry re-enters admission. Moving it to a different account would
      // leak the first account's slot until its lease expired.
      const first = await ledger.reserve('job-1', 'kaggle.video', pooledJob(), LAB, twoAccounts);
      const again = await ledger.reserve('job-1', 'kaggle.video', pooledJob(), LAB, twoAccounts);

      expect(first.ok && again.ok).toBe(true);
      if (!first.ok || !again.ok) return;
      expect(again.lease.poolCredentialId).toBe(first.lease.poolCredentialId);
      expect(await ledger.leases()).toHaveLength(1);
    });

    it('gives out each account exactly once under a concurrent stampede', async () => {
      // The race the Lua script exists to prevent: twenty admissions against
      // two accounts. Check-then-assign as two commands would hand several
      // jobs the same account.
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          ledger.reserve(`race-${index}`, 'kaggle.video', pooledJob(), LAB, twoAccounts),
        ),
      );

      const granted = results.filter((result) => result.ok);
      expect(granted).toHaveLength(2);

      const accounts = granted.map((result) => (result.ok ? result.lease.poolCredentialId : null));
      expect(new Set(accounts).size).toBe(2);
    });

    it('does not touch a pooled job’s local budget', async () => {
      await ledger.reserve('job-1', 'kaggle.video', pooledJob(), LAB, oneAccount);
      // The model runs on Kaggle's machine; a local 16 GB job must still fit.
      expect((await ledger.reserve('local', 'sdxl', gpuJob(12_000), LAB)).ok).toBe(true);
    });

    it('leaves an unpooled job unassigned', async () => {
      const result = await ledger.reserve('local', 'sdxl', gpuJob(1_000), LAB);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.lease.poolCredentialId).toBeUndefined();
    });
  });
});