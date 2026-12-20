import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalDiskStorageAdapter, StorageResolver } from '@homelab/storage';
import { ArtifactReconciler } from './artifact-reconciler.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The four states a two-phase write can strand, and what each resolves to.
 *
 * The storage side is a real adapter over a temp directory rather than a stub —
 * whether an object is there is the whole input to every decision below, so
 * faking it would be faking the thing under test. Only Prisma is stood in for,
 * because the alternative is a database per test run and the assertions here
 * are about which branch was taken, not about SQL.
 */

interface Row {
  id: string;
  storageKey: string;
  /** Left '' as rows written before the column had a value are — the resolver reads that as the hot tier. */
  backend: string;
  bucket: string;
  status: 'PENDING' | 'READY' | 'DELETING';
  bytes: bigint;
  checksum: string | null;
  createdAt: Date;
}

function fakePrisma(rows: Row[]) {
  return {
    client: {
      artifact: {
        findMany: async ({ where, take }: { where: { createdAt: { lt: Date } }; take: number }) =>
          rows
            .filter((row) => row.status !== 'READY' && row.createdAt < where.createdAt.lt)
            .slice(0, take),
        update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
          Object.assign(rows.find((row) => row.id === where.id)!, data);
        },
        delete: async ({ where }: { where: { id: string } }) => {
          rows.splice(
            rows.findIndex((row) => row.id === where.id),
            1,
          );
        },
      },
    },
  } as unknown as PrismaService;
}

const OLD = new Date(Date.now() - 60 * 60_000);

async function setup(rows: Row[]) {
  const root = await mkdtemp(join(tmpdir(), 'homelab-reconcile-'));
  const prisma = fakePrisma(rows);
  const storage = new LocalDiskStorageAdapter(root);
  const resolver = new StorageResolver({ backend: 'local', bucket: '', adapter: storage });
  return { rows, storage, reconciler: new ArtifactReconciler(prisma, resolver) };
}

const row = (over: Partial<Row> = {}): Row => ({
  id: 'a1',
  storageKey: 'artifacts/job1/a1/out.txt',
  backend: '',
  bucket: '',
  status: 'PENDING',
  bytes: 0n,
  checksum: null,
  createdAt: OLD,
  ...over,
});

describe('ArtifactReconciler', () => {
  it('promotes a PENDING row whose bytes did arrive', async () => {
    // The upload succeeded and the promotion did not — the one case where the
    // artifact is genuinely fine and only the row is behind.
    const { rows, storage, reconciler } = await setup([row()]);
    await storage.write('artifacts/job1/a1/out.txt', Buffer.from('hello'), {
      contentType: 'text/plain',
    });

    expect(await reconciler.sweep()).toMatchObject({ promoted: 1, dropped: 0 });
    expect(rows[0]).toMatchObject({ status: 'READY', bytes: 5n });
  });

  it('drops a PENDING row whose upload never landed', async () => {
    const { rows, reconciler } = await setup([row()]);

    expect(await reconciler.sweep()).toMatchObject({ promoted: 0, dropped: 1 });
    expect(rows).toHaveLength(0);
  });

  it('finishes a DELETING row whose object is still there', async () => {
    const { rows, storage, reconciler } = await setup([row({ status: 'DELETING' })]);
    await storage.write('artifacts/job1/a1/out.txt', Buffer.from('x'), {
      contentType: 'text/plain',
    });

    expect(await reconciler.sweep()).toMatchObject({ retried: 1, dropped: 1 });
    expect(await storage.exists('artifacts/job1/a1/out.txt')).toBe(false);
    expect(rows).toHaveLength(0);
  });

  it('clears a DELETING row whose object is already gone', async () => {
    const { rows, reconciler } = await setup([row({ status: 'DELETING' })]);

    expect(await reconciler.sweep()).toMatchObject({ retried: 0, dropped: 1 });
    expect(rows).toHaveLength(0);
  });

  it('leaves a row inside the grace period alone', async () => {
    // An upload still in flight must not have its row deleted out from under it.
    const { rows, reconciler } = await setup([row({ createdAt: new Date() })]);

    expect(await reconciler.sweep()).toMatchObject({ promoted: 0, dropped: 0 });
    expect(rows).toHaveLength(1);
  });

  it('never touches a READY row', async () => {
    const { rows, reconciler } = await setup([row({ status: 'READY' })]);

    await reconciler.sweep();
    expect(rows[0]).toMatchObject({ status: 'READY' });
  });
});
