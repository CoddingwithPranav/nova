import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { ArtifactTooLargeError, type StorageAdapter } from '@homelab/tool-sdk';
import { writeArtifact, type ArtifactRowStore } from './write-artifact.js';

function harness(overrides: { write?: StorageAdapter['write'] } = {}) {
  const rows: Parameters<ArtifactRowStore['createPending']>[0][] = [];
  const promoted: { id: string; bytes: number; checksum: string | null }[] = [];
  const objects = new Map<string, Buffer>();

  const store: ArtifactRowStore = {
    async createPending(row) {
      rows.push(row);
    },
    async markReady(id, bytes, checksum) {
      promoted.push({ id, bytes, checksum });
    },
  };

  const write: StorageAdapter['write'] =
    overrides.write ??
    (async (key, body) => {
      const chunks: Buffer[] = [];
      if (Buffer.isBuffer(body)) chunks.push(body);
      else for await (const chunk of body) chunks.push(Buffer.from(chunk as Buffer));
      const bytes = Buffer.concat(chunks);
      objects.set(key, bytes);
      return { key, bytes: bytes.length, checksum: 'etag-1' };
    });

  const adapter = { write } as unknown as StorageAdapter;

  return {
    rows,
    promoted,
    objects,
    config: { store, adapter, backend: 's3', bucket: 'homelab-artifacts', defaultMaxBytes: 1000 },
  };
}

describe('writeArtifact', () => {
  it('writes the row PENDING, then the bytes, then promotes it', async () => {
    const h = harness();
    const order: string[] = [];
    const spied = {
      ...h.config,
      store: {
        createPending: async (row: Parameters<ArtifactRowStore['createPending']>[0]) => {
          order.push('row');
          await h.config.store.createPending(row);
        },
        markReady: async (id: string, bytes: number, checksum: string | null) => {
          order.push('promote');
          await h.config.store.markReady(id, bytes, checksum);
        },
      },
      adapter: {
        write: async (...args: Parameters<StorageAdapter['write']>) => {
          order.push('bytes');
          return h.config.adapter.write(...args);
        },
      } as unknown as StorageAdapter,
    };

    const stored = await writeArtifact(
      spied,
      { jobId: 'job1', filename: 'out.png', kind: 'IMAGE', mimeType: 'image/png' },
      Buffer.from('hello'),
    );

    expect(order).toEqual(['row', 'bytes', 'promote']);
    expect(stored.bytes).toBe(5);
    expect(h.rows[0]?.status).toBeUndefined();
    expect(h.promoted[0]).toEqual({ id: stored.id, bytes: 5, checksum: 'etag-1' });
  });

  it('keys a job artifact under artifacts/<jobId>/<id>/', async () => {
    const h = harness();
    const stored = await writeArtifact(
      h.config,
      { jobId: 'job1', filename: 'out.png', kind: 'IMAGE', mimeType: 'image/png' },
      Buffer.from('x'),
    );
    expect(h.rows[0]?.storageKey).toBe(`artifacts/job1/${stored.id}/out.png`);
    expect(h.rows[0]?.source).toBe('JOB');
    expect(h.rows[0]?.jobId).toBe('job1');
  });

  it('keys an upload under uploads/<id>/ with no job', async () => {
    const h = harness();
    const stored = await writeArtifact(
      h.config,
      { jobId: null, filename: 'photo.png', kind: 'IMAGE', mimeType: 'image/png' },
      Buffer.from('x'),
    );
    expect(h.rows[0]?.storageKey).toBe(`uploads/${stored.id}/photo.png`);
    expect(h.rows[0]?.source).toBe('UPLOAD');
    expect(h.rows[0]?.jobId).toBeNull();
  });

  it('sanitises the filename in both the key and the row', async () => {
    const h = harness();
    await writeArtifact(
      h.config,
      { jobId: null, filename: '../../etc/passwd', kind: 'OTHER', mimeType: 'text/plain' },
      Buffer.from('x'),
    );
    expect(h.rows[0]?.filename).not.toContain('/');
    expect(h.rows[0]?.storageKey.split('/')).toHaveLength(3);
  });

  it('refuses a stream past the cap rather than storing it truncated', async () => {
    const h = harness();
    const big = Readable.from([Buffer.alloc(600), Buffer.alloc(600)]);
    await expect(
      writeArtifact(
        h.config,
        { jobId: null, filename: 'big.bin', kind: 'OTHER', mimeType: 'application/octet-stream' },
        big,
      ),
    ).rejects.toBeInstanceOf(ArtifactTooLargeError);
    // The row stays PENDING with no object: the reconciler's business, not a
    // half-written file presented as complete.
    expect(h.promoted).toHaveLength(0);
  });

  it('leaves the row PENDING when the store write fails', async () => {
    const h = harness({
      write: vi.fn(async () => {
        throw new Error('bucket unreachable');
      }) as unknown as StorageAdapter['write'],
    });
    await expect(
      writeArtifact(
        h.config,
        { jobId: 'job1', filename: 'a.txt', kind: 'TEXT', mimeType: 'text/plain' },
        Buffer.from('x'),
      ),
    ).rejects.toThrow('bucket unreachable');
    expect(h.rows).toHaveLength(1);
    expect(h.promoted).toHaveLength(0);
  });
});
