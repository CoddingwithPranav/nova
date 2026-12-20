import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type {
  ByteRange,
  DeleteResult,
  ListObjectsOptions,
  ListedObject,
  ObjectPage,
  StorageAdapter,
  StoredObjectStat,
  WriteObjectOptions,
  WrittenObject,
} from '@homelab/tool-sdk';
import { assertSafeKey, assertSafePrefix } from './keys.js';

/**
 * Google Drive as an **archive** tier — never the hot store.
 *
 * Measured and documented limits make Drive unfit for the live path: about
 * two requests a second per user, 750 GB of upload a day, no presigned URLs,
 * and a listing that is a search. It is very good at holding five terabytes
 * of finished video cheaply, which is the only job it has here: the archive
 * sweeper copies a finished, kept-or-published artifact in, verifies the MD5,
 * re-points the row, and deletes the hot copy. Reads come back through the
 * API's own content route like any other tier.
 *
 * Driven over Drive's REST API with plain `fetch` — no SDK. The whole surface
 * used is six endpoints, and an SDK would be the third one in this package
 * for a backend that is deliberately not first-class.
 *
 * **Keys.** Drive has no paths; a "folder" is a parent id and a name may
 * repeat. Creating a folder per key segment would cost a request each at two
 * a second, so every object is a file *directly in the one lab folder*, its
 * exact storage key kept in an `appProperties` entry and its name derived
 * from the key. Lookups are a properties query, which Drive indexes.
 *
 * **Auth.** A token supplier, not a token: the OAuth access token lives an
 * hour and the vault renews it. The adapter asks for the current one per
 * request and never sees the refresh token.
 */

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

/** The `appProperties` entry that carries the full storage key. */
export const DRIVE_KEY_PROPERTY = 'homelabKey';

/** Drive's own listing ceiling. */
const LIST_MAX = 1000;

/**
 * Resumable uploads go up in chunks that must be a multiple of 256 KiB; eight
 * megabytes keeps a 100 MB video to a dozen requests without holding much.
 */
const CHUNK = 8 * 1024 * 1024;

/** The fields every file read asks for — everything `stat` and `list` report. */
const FIELDS = 'id,name,size,md5Checksum,modifiedTime,appProperties,trashed';

export interface DriveStorageOptions {
  /** The one folder the lab owns. Everything lives directly inside it. */
  folderId: string;
  /** The current OAuth access token. Called per request; renewal is the caller's. */
  token(): Promise<string>;
  /**
   * Minimum gap between requests. Drive allows ~12 000 per user per minute on
   * paper and throttles far below that in practice; 600 ms keeps a sweep at
   * under two a second, which measured as the level Drive stops answering
   * 403 `userRateLimitExceeded` at.
   */
  minGapMs?: number;
  fetchImpl?: typeof fetch;
}

/** A key as a Drive file name: flat, and reversible. */
export function driveNameOf(key: string): string {
  // Percent-encode, then swap the slash so the name reads as a path at a
  // glance in the Drive UI without *being* one.
  return encodeURIComponent(key).replace(/%2F/g, '／');
}

export function keyOfDriveName(name: string): string {
  return decodeURIComponent(name.replace(/／/g, '%2F'));
}

export function rangeHeaderOf(range: ByteRange | undefined): string | undefined {
  return range ? `bytes=${range.start}-${range.end}` : undefined;
}

interface DriveFile {
  id: string;
  name: string;
  size?: string;
  md5Checksum?: string;
  modifiedTime?: string;
  appProperties?: Record<string, string>;
  trashed?: boolean;
}

export class DriveStorageAdapter implements StorageAdapter {
  private readonly fetchImpl: typeof fetch;
  private readonly minGapMs: number;
  private lastRequestAt = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: DriveStorageOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.minGapMs = options.minGapMs ?? 600;
  }

  async write(key: string, body: Buffer | Readable, options: WriteObjectOptions): Promise<WrittenObject> {
    assertSafeKey(key);
    // Overwrite semantics, as the contract says: a second write to a key
    // replaces, so an existing file is removed first rather than duplicated.
    const existing = await this.find(key);
    if (existing) await this.request(`${API}/files/${existing.id}`, { method: 'DELETE' });

    const metadata = {
      name: driveNameOf(key),
      parents: [this.options.folderId],
      appProperties: { [DRIVE_KEY_PROPERTY]: key, ...(options.metadata ?? {}) },
      mimeType: options.contentType,
    };

    // Resumable in every case. A Buffer could go in one multipart request,
    // but two code paths for one contract is how the small one rots.
    const start = await this.request(`${UPLOAD}/files?uploadType=resumable&fields=${FIELDS}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': options.contentType },
      body: JSON.stringify(metadata),
    });
    const session = start.headers.get('location');
    if (!session) throw new Error('Drive did not return a resumable upload session');

    const chunks = Buffer.isBuffer(body) ? Readable.from([body]) : body;
    let offset = 0;
    let pending = Buffer.alloc(0);
    let finalFile: DriveFile | null = null;

    const send = async (chunk: Buffer, total: number | '*') => {
      const end = offset + chunk.length - 1;
      const response = await this.request(session, {
        method: 'PUT',
        headers: {
          'content-length': String(chunk.length),
          'content-range': `bytes ${offset}-${end}/${total}`,
        },
        body: chunk,
        accept: [200, 201, 308],
      });
      offset += chunk.length;
      if (response.status === 200 || response.status === 201) {
        finalFile = (await response.json()) as DriveFile;
      }
    };

    for await (const piece of chunks) {
      pending = Buffer.concat([pending, Buffer.isBuffer(piece) ? piece : Buffer.from(piece)]);
      while (pending.length >= CHUNK) {
        await send(pending.subarray(0, CHUNK), '*');
        pending = pending.subarray(CHUNK);
      }
    }
    // The last chunk names the total, which is what closes the session.
    await send(pending, offset + pending.length);

    if (!finalFile) throw new Error('Drive upload finished without returning the file');
    const file = finalFile as DriveFile;
    return { key, bytes: Number(file.size ?? offset), checksum: file.md5Checksum ?? null };
  }

  async read(key: string, range?: ByteRange): Promise<Readable> {
    const file = await this.require(key);
    const header = rangeHeaderOf(range);
    const response = await this.request(`${API}/files/${file.id}?alt=media`, {
      method: 'GET',
      headers: header ? { range: header } : {},
      accept: [200, 206],
    });
    if (!response.body) return Readable.from([]);
    return Readable.fromWeb(response.body as WebReadableStream);
  }

  async stat(key: string): Promise<StoredObjectStat | null> {
    const file = await this.find(key);
    return file ? statOf(file) : null;
  }

  async exists(key: string): Promise<boolean> {
    return (await this.find(key)) !== null;
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    const file = await this.find(key);
    if (!file) return; // already gone is success, per the contract
    await this.request(`${API}/files/${file.id}`, { method: 'DELETE', accept: [200, 204, 404] });
  }

  async deleteMany(keys: string[]): Promise<DeleteResult[]> {
    // Drive's batch endpoint is multipart/mixed and worth nothing at two
    // requests a second; sequential is the honest shape of this backend.
    const results: DeleteResult[] = [];
    for (const key of keys) {
      try {
        await this.delete(key);
        results.push({ key, deleted: true });
      } catch (cause) {
        results.push({ key, deleted: false, error: cause instanceof Error ? cause.message : String(cause) });
      }
    }
    return results;
  }

  async list(prefix: string, options: ListObjectsOptions = {}): Promise<ObjectPage> {
    assertSafePrefix(prefix);
    const limit = Math.min(Math.max(options.limit ?? LIST_MAX, 1), LIST_MAX);
    // A property query cannot express "starts with", so the folder is listed
    // and filtered here. Fine for an archive that is only ever listed by the
    // migration tool; the hot tier is what the reconciler and cleanup scan.
    const params = new URLSearchParams({
      q: `'${this.options.folderId}' in parents and trashed = false`,
      fields: `nextPageToken,files(${FIELDS})`,
      pageSize: String(limit),
      ...(options.cursor ? { pageToken: options.cursor } : {}),
    });
    const response = await this.request(`${API}/files?${params}`, { method: 'GET' });
    const page = (await response.json()) as { files?: DriveFile[]; nextPageToken?: string };
    const objects: ListedObject[] = (page.files ?? [])
      .map((file) => ({ file, key: file.appProperties?.[DRIVE_KEY_PROPERTY] ?? keyOfDriveName(file.name) }))
      .filter(({ key }) => key.startsWith(prefix))
      .map(({ file, key }) => ({ key, ...statOf(file) }));
    return { objects, cursor: page.nextPageToken ?? null };
  }

  async copy(from: string, to: string): Promise<WrittenObject> {
    assertSafeKey(to);
    const source = await this.require(from);
    const existing = await this.find(to);
    if (existing) await this.request(`${API}/files/${existing.id}`, { method: 'DELETE' });
    const response = await this.request(`${API}/files/${source.id}/copy?fields=${FIELDS}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({
        name: driveNameOf(to),
        parents: [this.options.folderId],
        appProperties: { ...(source.appProperties ?? {}), [DRIVE_KEY_PROPERTY]: to },
      }),
    });
    const file = (await response.json()) as DriveFile;
    return { key: to, bytes: Number(file.size ?? 0), checksum: file.md5Checksum ?? null };
  }

  async move(from: string, to: string): Promise<WrittenObject> {
    // A rename in place would be atomic on Drive, but the contract's move is
    // copy-then-delete so that a crash leaves both, never neither.
    const written = await this.copy(from, to);
    await this.delete(from);
    return written;
  }

  // ── internals ────────────────────────────────────────────────────────────

  private async find(key: string): Promise<DriveFile | null> {
    assertSafeKey(key);
    const params = new URLSearchParams({
      q: `appProperties has { key='${DRIVE_KEY_PROPERTY}' and value='${key.replace(/'/g, "\\'")}' } and '${this.options.folderId}' in parents and trashed = false`,
      fields: `files(${FIELDS})`,
      pageSize: '1',
    });
    const response = await this.request(`${API}/files?${params}`, { method: 'GET' });
    const page = (await response.json()) as { files?: DriveFile[] };
    return page.files?.[0] ?? null;
  }

  private async require(key: string): Promise<DriveFile> {
    const file = await this.find(key);
    if (!file) throw new Error(`Drive has no object for key ${key}`);
    return file;
  }

  /**
   * One request, paced. Every call goes through here so the gap is enforced
   * in exactly one place and a burst from `deleteMany` cannot trip the
   * per-user limit.
   */
  private async request(
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string | Buffer; accept?: number[] },
  ): Promise<Response> {
    await this.pace();
    const token = await this.options.token();
    const response = await this.fetchImpl(url, {
      method: init.method,
      headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const ok = init.accept ? init.accept.includes(response.status) : response.ok;
    if (!ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Drive answered ${response.status} to ${init.method} ${url.split('?')[0]}: ${text.slice(0, 300)}`);
    }
    return response;
  }

  private pace(): Promise<void> {
    const turn = this.queue.then(async () => {
      const wait = this.lastRequestAt + this.minGapMs - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      this.lastRequestAt = Date.now();
    });
    this.queue = turn.catch(() => undefined);
    return turn;
  }
}

function statOf(file: DriveFile): StoredObjectStat {
  return {
    bytes: Number(file.size ?? 0),
    modifiedAt: file.modifiedTime ? new Date(file.modifiedTime) : new Date(0),
    checksum: file.md5Checksum ?? null,
  };
}
