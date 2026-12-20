import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { StorageAdapter } from '@homelab/tool-sdk';
import { LocalDiskStorageAdapter } from './local.js';
import { S3StorageAdapter } from './s3.js';

/**
 * One suite, every adapter.
 *
 * The point of the storage abstraction is that callers cannot tell the
 * implementations apart, and the only way to keep that true is to hold them all
 * to the same cases. A behaviour asserted here is part of the contract; an
 * adapter that cannot satisfy it is not a valid backend.
 *
 * The local adapter always runs. The S3 adapter runs only when `S3_TEST_ENDPOINT`
 * points at a real store, so `pnpm turbo test` stays green without Docker — see
 * docs/storage.md for the one-liner that runs it against MinIO.
 */

function conformanceSuite(name: string, makeAdapter: () => Promise<StorageAdapter>) {
  describe(name, () => {
    it('round-trips written bytes', async () => {
      const adapter = await makeAdapter();
      await adapter.write('artifacts/job1/a1/out.txt', Buffer.from('hello'), {
        contentType: 'text/plain',
      });

      expect(await collect(await adapter.read('artifacts/job1/a1/out.txt'))).toBe('hello');
    });

    it('reads back only the requested byte range', async () => {
      const adapter = await makeAdapter();
      await adapter.write('artifacts/job1/a2/digits.txt', Buffer.from('0123456789'), {
        contentType: 'text/plain',
      });

      const slice = await adapter.read('artifacts/job1/a2/digits.txt', { start: 2, end: 5 });
      // The end of an HTTP range is inclusive, and so is ByteRange. A adapter
      // that treated it as exclusive would truncate every video seek by a byte.
      expect(await collect(slice)).toBe('2345');
    });

    it('uploads a stream without being told its length', async () => {
      const adapter = await makeAdapter();
      const body = Readable.from([Buffer.from('streamed '), Buffer.from('in parts')]);
      const written = await adapter.write('artifacts/job1/a3/big.bin', body, {
        contentType: 'application/octet-stream',
      });

      expect(written.bytes).toBe(17);
      expect(await collect(await adapter.read('artifacts/job1/a3/big.bin'))).toBe(
        'streamed in parts',
      );
    });

    it('stores an empty object rather than nothing at all', async () => {
      const adapter = await makeAdapter();
      const written = await adapter.write('artifacts/job1/a4/empty.txt', Buffer.alloc(0), {
        contentType: 'text/plain',
      });

      expect(written.bytes).toBe(0);
      expect(await adapter.exists('artifacts/job1/a4/empty.txt')).toBe(true);
      expect((await adapter.stat('artifacts/job1/a4/empty.txt'))?.bytes).toBe(0);
    });

    it('reports the size and mtime the object actually has', async () => {
      const adapter = await makeAdapter();
      const before = Date.now();
      await adapter.write('artifacts/job1/a5/a.txt', Buffer.from('twelve bytes'), {
        contentType: 'text/plain',
      });

      const stats = await adapter.stat('artifacts/job1/a5/a.txt');
      expect(stats?.bytes).toBe(12);
      expect(stats?.modifiedAt.getTime()).toBeGreaterThanOrEqual(before - 5000);
    });

    it('answers null for a missing object instead of throwing', async () => {
      const adapter = await makeAdapter();
      // A row whose bytes are gone is an ordinary state the Files view renders
      // as "missing"; making it an exception would hide it behind a 500.
      expect(await adapter.stat('artifacts/job1/nope/none.txt')).toBeNull();
      expect(await adapter.exists('artifacts/job1/nope/none.txt')).toBe(false);
    });

    it('deletes the bytes and then tolerates being asked again', async () => {
      const adapter = await makeAdapter();
      await adapter.write('artifacts/job1/a6/gone.txt', Buffer.from('x'), {
        contentType: 'text/plain',
      });

      await adapter.delete('artifacts/job1/a6/gone.txt');
      expect(await adapter.stat('artifacts/job1/a6/gone.txt')).toBeNull();
      // A row whose object has already vanished must still be removable.
      await expect(adapter.delete('artifacts/job1/a6/gone.txt')).resolves.toBeUndefined();
    });

    it('deletes many keys and reports each one', async () => {
      const adapter = await makeAdapter();
      const keys = ['artifacts/job2/b1/x.txt', 'artifacts/job2/b2/y.txt'];
      for (const key of keys) {
        await adapter.write(key, Buffer.from('x'), { contentType: 'text/plain' });
      }

      const results = await adapter.deleteMany([...keys, 'artifacts/job2/b3/absent.txt']);
      expect(results.filter((r) => r.deleted)).toHaveLength(3);
      expect(await adapter.exists(keys[0]!)).toBe(false);
    });

    it('accepts an empty batch without a round-trip', async () => {
      const adapter = await makeAdapter();
      expect(await adapter.deleteMany([])).toEqual([]);
    });

    it('keeps two artifacts that share a filename apart', async () => {
      const adapter = await makeAdapter();
      // This is the property the id segment in the key exists for: the old
      // kind/job/filename layout overwrote the first file with the second.
      await adapter.write('artifacts/job3/first/echo.txt', Buffer.from('one'), {
        contentType: 'text/plain',
      });
      await adapter.write('artifacts/job3/second/echo.txt', Buffer.from('two'), {
        contentType: 'text/plain',
      });

      expect(await collect(await adapter.read('artifacts/job3/first/echo.txt'))).toBe('one');
      expect(await collect(await adapter.read('artifacts/job3/second/echo.txt'))).toBe('two');
    });


    it('lists the objects under a prefix and nothing else', async () => {
      const adapter = await makeAdapter();
      // A unique prefix per case: the local adapter gets a fresh temp root, but
      // the S3 run reuses one bucket across the whole suite and across runs.
      const run = uniquePrefix();
      await adapter.write(`artifacts/${run}/c1/a.txt`, Buffer.from('a'), {
        contentType: 'text/plain',
      });
      await adapter.write(`artifacts/${run}/c2/b.txt`, Buffer.from('b'), {
        contentType: 'text/plain',
      });
      await adapter.write(`artifacts/${uniquePrefix()}/c3/elsewhere.txt`, Buffer.from('c'), {
        contentType: 'text/plain',
      });

      const page = await adapter.list(`artifacts/${run}/`);
      expect(page.objects.map((o) => o.key).sort()).toEqual([
        `artifacts/${run}/c1/a.txt`,
        `artifacts/${run}/c2/b.txt`,
      ]);
      expect(page.cursor).toBeNull();
      expect(page.objects[0]?.bytes).toBe(1);
    });

    it('lists nothing for a prefix that matches nothing', async () => {
      const adapter = await makeAdapter();
      const page = await adapter.list(`artifacts/${uniquePrefix()}/`);
      expect(page.objects).toEqual([]);
      expect(page.cursor).toBeNull();
    });

    it('pages a listing and resumes exactly where it left off', async () => {
      const adapter = await makeAdapter();
      const run = uniquePrefix();
      for (const name of ['a', 'b', 'c']) {
        await adapter.write(`artifacts/${run}/${name}/f.txt`, Buffer.from(name), {
          contentType: 'text/plain',
        });
      }

      const first = await adapter.list(`artifacts/${run}/`, { limit: 2 });
      expect(first.objects).toHaveLength(2);
      // A cursor is what says more remain — a full page does not, and a caller
      // that stopped on a short page would silently miss the tail.
      expect(first.cursor).not.toBeNull();

      const second = await adapter.list(`artifacts/${run}/`, {
        limit: 2,
        cursor: first.cursor!,
      });
      expect(second.cursor).toBeNull();

      const seen = [...first.objects, ...second.objects].map((o) => o.key);
      // No key appears twice and none is skipped: that is the whole contract.
      expect(new Set(seen).size).toBe(3);
    });

    it('refuses a listing prefix that tries to climb out of the namespace', async () => {
      const adapter = await makeAdapter();
      for (const prefix of ['../', 'artifacts/../../etc/', '/etc/']) {
        await expect(adapter.list(prefix)).rejects.toThrow();
      }
    });

    it('copies bytes to a new key and leaves the original in place', async () => {
      const adapter = await makeAdapter();
      const run = uniquePrefix();
      await adapter.write(`artifacts/${run}/d1/source.txt`, Buffer.from('copy me'), {
        contentType: 'text/plain',
      });

      const written = await adapter.copy(
        `artifacts/${run}/d1/source.txt`,
        `artifacts/${run}/d2/target.txt`,
      );

      expect(written.bytes).toBe(7);
      expect(await collect(await adapter.read(`artifacts/${run}/d2/target.txt`))).toBe('copy me');
      expect(await adapter.exists(`artifacts/${run}/d1/source.txt`)).toBe(true);
    });

    it('overwrites the destination of a copy', async () => {
      const adapter = await makeAdapter();
      const run = uniquePrefix();
      await adapter.write(`artifacts/${run}/e1/from.txt`, Buffer.from('new'), {
        contentType: 'text/plain',
      });
      await adapter.write(`artifacts/${run}/e2/to.txt`, Buffer.from('old and longer'), {
        contentType: 'text/plain',
      });

      await adapter.copy(`artifacts/${run}/e1/from.txt`, `artifacts/${run}/e2/to.txt`);
      expect(await collect(await adapter.read(`artifacts/${run}/e2/to.txt`))).toBe('new');
    });

    it('fails a copy of a source that is not there', async () => {
      const adapter = await makeAdapter();
      const run = uniquePrefix();
      // Silently creating an empty object would be far worse than an error:
      // the migration verifies by size, and a zero-byte "success" would pass.
      await expect(
        adapter.copy(`artifacts/${run}/absent/none.txt`, `artifacts/${run}/f1/out.txt`),
      ).rejects.toThrow();
    });

    it('moves bytes and removes the source', async () => {
      const adapter = await makeAdapter();
      const run = uniquePrefix();
      await adapter.write(`artifacts/${run}/g1/source.txt`, Buffer.from('move me'), {
        contentType: 'text/plain',
      });

      const written = await adapter.move(
        `artifacts/${run}/g1/source.txt`,
        `artifacts/${run}/g2/target.txt`,
      );

      expect(written.key).toBe(`artifacts/${run}/g2/target.txt`);
      expect(await collect(await adapter.read(`artifacts/${run}/g2/target.txt`))).toBe('move me');
      expect(await adapter.exists(`artifacts/${run}/g1/source.txt`)).toBe(false);
    });

    it('leaves the source intact when a move cannot copy', async () => {
      const adapter = await makeAdapter();
      const run = uniquePrefix();
      // The failure direction that matters: a move must never delete a source
      // whose bytes did not land anywhere else.
      await expect(
        adapter.move(`artifacts/${run}/absent/none.txt`, `artifacts/${run}/h1/out.txt`),
      ).rejects.toThrow();
      expect(await adapter.exists(`artifacts/${run}/h1/out.txt`)).toBe(false);
    });

    it('refuses copy and move keys that climb out of the namespace', async () => {
      const adapter = await makeAdapter();
      await expect(adapter.copy('../escape.txt', 'artifacts/job9/i1/ok.txt')).rejects.toThrow();
      await expect(adapter.copy('artifacts/job9/i1/ok.txt', '../escape.txt')).rejects.toThrow();
      await expect(adapter.move('artifacts/job9/i1/ok.txt', '/etc/passwd')).rejects.toThrow();
    });

    it('refuses a key that tries to climb out of the namespace', async () => {
      const adapter = await makeAdapter();
      for (const key of ['../../etc/passwd', 'artifacts/../../etc/passwd', '/etc/passwd']) {
        await expect(adapter.read(key)).rejects.toThrow();
        await expect(adapter.stat(key)).rejects.toThrow();
        await expect(adapter.delete(key)).rejects.toThrow();
      }
    });
  });
}

/**
 * A prefix no other case will touch. The S3 run shares one bucket across the
 * suite and across runs, so a listing case that assumed an empty namespace
 * would pass alone and fail in company.
 */
let prefixCounter = 0;
function uniquePrefix(): string {
  prefixCounter += 1;
  return `conf-${Date.now().toString(36)}-${prefixCounter}`;
}

async function collect(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}

conformanceSuite('LocalDiskStorageAdapter', async () => {
  const root = await mkdtemp(join(tmpdir(), 'homelab-storage-'));
  return new LocalDiskStorageAdapter(root);
});

const endpoint = process.env.S3_TEST_ENDPOINT;
const describeS3 = endpoint ? describe : describe.skip;

describeS3('S3StorageAdapter (requires S3_TEST_ENDPOINT)', () => {
  conformanceSuite('S3StorageAdapter', async () =>
    Promise.resolve(
      new S3StorageAdapter({
        STORAGE_PROVIDER: 's3',
        S3_ENDPOINT: endpoint!,
        S3_REGION: process.env.S3_TEST_REGION ?? 'us-east-1',
        S3_BUCKET: process.env.S3_TEST_BUCKET ?? 'homelab-artifacts-test',
        S3_ACCESS_KEY_ID: process.env.S3_TEST_ACCESS_KEY_ID ?? 'minioadmin',
        S3_SECRET_ACCESS_KEY: process.env.S3_TEST_SECRET_ACCESS_KEY ?? 'minioadmin',
        S3_FORCE_PATH_STYLE: true,
      }),
    ),
  );
});
