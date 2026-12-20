import { describe, expect, it } from 'vitest';
import { DriveStorageAdapter, driveNameOf, keyOfDriveName, rangeHeaderOf, DRIVE_KEY_PROPERTY } from './drive.js';

describe('a storage key as a Drive file name', () => {
  it('is stored flat under the folder, with the key kept whole in a property', () => {
    // Drive "folders" are just parents, and creating one per path segment
    // costs a request each at two a second. One folder, flat names, and the
    // exact key in an appProperty so a listing can rebuild it.
    const name = driveNameOf('artifacts/job1/art1/final.mp4');
    expect(name).not.toContain('/');
    expect(keyOfDriveName(name)).toBe('artifacts/job1/art1/final.mp4');
  });

  it('round-trips every character a key may carry', () => {
    for (const key of ['uploads/a-b_c.d/x y.png', 'artifacts/j/a/f.poster.jpg', 'artifacts/j/a/名前.mp4']) {
      expect(keyOfDriveName(driveNameOf(key))).toBe(key);
    }
  });

  it('names the property the key is kept under, so a listing can ask for it', () => {
    expect(DRIVE_KEY_PROPERTY).toBe('homelabKey');
  });
});

describe('rangeHeaderOf', () => {
  it('is bytes=start-end for a slice, and absent for the whole file', () => {
    expect(rangeHeaderOf({ start: 10, end: 19 })).toBe('bytes=10-19');
    expect(rangeHeaderOf(undefined)).toBeUndefined();
  });
});

/**
 * A fake Drive: enough of the REST protocol to prove the adapter drives it
 * right — the properties query, the resumable upload's 308-then-200 dance,
 * the last chunk carrying the total, alt=media with a Range.
 */
function fakeDrive() {
  const files = new Map<string, { id: string; key: string; bytes: Buffer; mime: string }>();
  const sessions = new Map<string, { key: string; mime: string; parts: Buffer[] }>();
  const calls: string[] = [];
  let ids = 0;

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url.pathname}`);
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const wanted = /value='([^']*)'/.exec(q)?.[1];
      const list = [...files.values()].filter((f) => (wanted ? f.key === wanted : true));
      return json({ files: list.map((f) => ({ id: f.id, name: f.key, size: String(f.bytes.length), md5Checksum: `md5-${f.bytes.length}`, modifiedTime: '2026-09-18T00:00:00Z', appProperties: { homelabKey: f.key } })) });
    }
    if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(String(init?.body)) as { appProperties: { homelabKey: string }; mimeType: string };
      const id = `sess-${++ids}`;
      sessions.set(id, { key: meta.appProperties.homelabKey, mime: meta.mimeType, parts: [] });
      return new Response(null, { status: 200, headers: { location: `https://upload.local/session/${id}` } });
    }
    if (url.hostname === 'upload.local' && method === 'PUT') {
      const session = sessions.get(url.pathname.split('/').pop()!)!;
      session.parts.push(Buffer.from(init!.body as Buffer));
      const range = (init!.headers as Record<string, string>)['content-range'];
      const total = range.split('/')[1];
      if (total === '*') return new Response(null, { status: 308 });
      const bytes = Buffer.concat(session.parts);
      const id = `file-${++ids}`;
      files.set(id, { id, key: session.key, bytes, mime: session.mime });
      return json({ id, name: session.key, size: String(bytes.length), md5Checksum: `md5-${bytes.length}`, appProperties: { homelabKey: session.key } });
    }
    const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (fileMatch && method === 'DELETE') {
      files.delete(fileMatch[1]!);
      return new Response(null, { status: 204 });
    }
    if (fileMatch && method === 'GET' && url.searchParams.get('alt') === 'media') {
      const file = files.get(fileMatch[1]!)!;
      const range = (init?.headers as Record<string, string> | undefined)?.['range'];
      if (range) {
        const [start, end] = range.replace('bytes=', '').split('-').map(Number);
        return new Response(new Uint8Array(file.bytes.subarray(start, end! + 1)), { status: 206 });
      }
      return new Response(new Uint8Array(file.bytes), { status: 200 });
    }
    return new Response('unhandled', { status: 500 });
  }) as typeof fetch;

  return { fetchImpl, files, calls };
}

const collect = async (stream: NodeJS.ReadableStream) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks);
};

describe('DriveStorageAdapter against a fake Drive', () => {
  const adapterFor = (drive: ReturnType<typeof fakeDrive>) =>
    new DriveStorageAdapter({ folderId: 'folder', token: async () => 'tok', fetchImpl: drive.fetchImpl, minGapMs: 0 });

  it('writes through a resumable session and reports the checksum Drive issued', async () => {
    const drive = fakeDrive();
    const adapter = adapterFor(drive);
    const written = await adapter.write('artifacts/j/a/f.mp4', Buffer.from('hello drive'), { contentType: 'video/mp4' });
    expect(written).toEqual({ key: 'artifacts/j/a/f.mp4', bytes: 11, checksum: 'md5-11' });
    expect([...drive.files.values()][0]?.bytes.toString()).toBe('hello drive');
  });

  it('streams a large body in chunks, the last one naming the total', async () => {
    const drive = fakeDrive();
    const adapter = adapterFor(drive);
    const big = Buffer.alloc(9 * 1024 * 1024, 7); // over one chunk
    const { Readable } = await import('node:stream');
    const written = await adapter.write('artifacts/j/a/big.bin', Readable.from([big.subarray(0, 5_000_000), big.subarray(5_000_000)]), { contentType: 'application/octet-stream' });
    expect(written.bytes).toBe(big.length);
    const puts = drive.calls.filter((c) => c.startsWith('PUT'));
    expect(puts.length).toBeGreaterThan(1);
  });

  it('finds a key by its property, stats it, and reads it back — whole and by range', async () => {
    const drive = fakeDrive();
    const adapter = adapterFor(drive);
    await adapter.write('artifacts/j/a/f.txt', Buffer.from('0123456789'), { contentType: 'text/plain' });
    expect(await adapter.stat('artifacts/j/a/f.txt')).toMatchObject({ bytes: 10, checksum: 'md5-10' });
    expect(await adapter.exists('artifacts/j/a/f.txt')).toBe(true);
    expect((await collect(await adapter.read('artifacts/j/a/f.txt'))).toString()).toBe('0123456789');
    expect((await collect(await adapter.read('artifacts/j/a/f.txt', { start: 2, end: 4 }))).toString()).toBe('234');
  });

  it('answers null, not an error, for a key that is not there', async () => {
    const adapter = adapterFor(fakeDrive());
    expect(await adapter.stat('artifacts/j/a/nope')).toBeNull();
    expect(await adapter.exists('artifacts/j/a/nope')).toBe(false);
    await expect(adapter.delete('artifacts/j/a/nope')).resolves.toBeUndefined();
  });

  it('overwrites on a second write to the same key rather than duplicating', async () => {
    const drive = fakeDrive();
    const adapter = adapterFor(drive);
    await adapter.write('artifacts/j/a/f.txt', Buffer.from('one'), { contentType: 'text/plain' });
    await adapter.write('artifacts/j/a/f.txt', Buffer.from('two'), { contentType: 'text/plain' });
    expect(drive.files.size).toBe(1);
    expect((await collect(await adapter.read('artifacts/j/a/f.txt'))).toString()).toBe('two');
  });

  it('sends the bearer token on every request', async () => {
    const drive = fakeDrive();
    const seen: string[] = [];
    const spying = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push((init?.headers as Record<string, string>)['authorization']);
      return drive.fetchImpl(input, init);
    }) as typeof fetch;
    const adapter = new DriveStorageAdapter({ folderId: 'folder', token: async () => 'secret-token', fetchImpl: spying, minGapMs: 0 });
    await adapter.stat('artifacts/j/a/x');
    expect(seen).toEqual(['Bearer secret-token']);
  });

  it('paces requests to the configured gap', async () => {
    const drive = fakeDrive();
    const adapter = new DriveStorageAdapter({ folderId: 'folder', token: async () => 't', fetchImpl: drive.fetchImpl, minGapMs: 40 });
    const started = Date.now();
    await Promise.all([adapter.exists('artifacts/a/b/1'), adapter.exists('artifacts/a/b/2'), adapter.exists('artifacts/a/b/3')]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(75);
  });
});
