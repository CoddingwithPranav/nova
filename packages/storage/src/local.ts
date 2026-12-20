import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, readdir, rm, stat, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  ByteRange,
  DeleteResult,
  ListedObject,
  ListObjectsOptions,
  ObjectPage,
  StorageAdapter,
  StoredObjectStat,
  WriteObjectOptions,
  WrittenObject,
} from '@homelab/tool-sdk';
import { assertSafeKey, assertSafePrefix } from './keys.js';

/** Matches the S3 page ceiling, so the conformance suite sees one behaviour. */
const LIST_MAX = 1000;

/**
 * Objects on the local filesystem, under a storage root.
 *
 * Kept after the move to object storage for three reasons: it is what
 * `STORAGE_PROVIDER=local` selects for a lab that does not want a MinIO
 * container, it is the source side of the migration, and it lets the adapter
 * conformance suite run in CI without Docker.
 */
export class LocalDiskStorageAdapter implements StorageAdapter {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async write(
    key: string,
    body: Buffer | Readable,
    _options: WriteObjectOptions,
  ): Promise<WrittenObject> {
    const absolute = this.resolveKey(key);
    await mkdir(dirname(absolute), { recursive: true });

    if (Buffer.isBuffer(body)) {
      await pipeline(Readable.from(body), createWriteStream(absolute));
    } else {
      await pipeline(body, createWriteStream(absolute));
    }

    // Measured from the file rather than the input, so a truncated stream is
    // recorded as what actually landed.
    const written = await stat(absolute);
    // A filesystem issues no entity tag. Null is the honest answer; callers
    // that need one (the migration verifier) hash the bytes themselves.
    return { key, bytes: written.size, checksum: null };
  }

  async read(key: string, range?: ByteRange): Promise<Readable> {
    const absolute = this.resolveKey(key);
    await stat(absolute);
    // `end` is inclusive in both createReadStream and HTTP Range, so it passes
    // through unchanged.
    return range
      ? createReadStream(absolute, { start: range.start, end: range.end })
      : createReadStream(absolute);
  }

  async stat(key: string): Promise<StoredObjectStat | null> {
    try {
      const stats = await stat(this.resolveKey(key));
      return { bytes: stats.size, modifiedAt: stats.mtime, checksum: null };
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw cause;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(key)) !== null;
  }

  async delete(key: string): Promise<void> {
    const absolute = this.resolveKey(key);
    try {
      await unlink(absolute);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    }
    // Unlike a bucket, a filesystem keeps the directories. Pruning the now-empty
    // ones is what stops `storage/` filling with husks of deleted artifacts.
    await this.pruneEmptyParents(dirname(absolute));
  }

  /**
   * No batch primitive exists on a filesystem, so this is a loop — but it is a
   * loop of local unlinks, which is a different cost from a loop of round-trips.
   * Failures are collected rather than thrown so one bad key cannot abandon the
   * rest of a bulk delete half-done.
   */
  async deleteMany(keys: string[]): Promise<DeleteResult[]> {
    const results: DeleteResult[] = [];
    for (const key of keys) {
      try {
        await this.delete(key);
        results.push({ key, deleted: true });
      } catch (cause) {
        results.push({ key, deleted: false, error: (cause as Error).message });
      }
    }
    return results;
  }


  /**
   * A filesystem has no key listing, so the tree is walked and the results
   * sorted to give the lexicographic order S3 guarantees. That is O(tree) per
   * call rather than O(page), which is acceptable because this adapter serves
   * development, the conformance suite and the migration's source side — none
   * of which list a bucket in a hot loop.
   *
   * The cursor is the last key of the previous page rather than an opaque
   * token: the order is total and stable, so "everything after this key" is a
   * correct resumption point and survives a process restart.
   */
  async list(prefix: string, options: ListObjectsOptions = {}): Promise<ObjectPage> {
    assertSafePrefix(prefix);
    const limit = Math.min(Math.max(1, options.limit ?? LIST_MAX), LIST_MAX);

    const all = (await this.walk(this.root))
      .filter((entry) => entry.key.startsWith(prefix))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const cursor = options.cursor;
    const start = cursor === undefined ? 0 : all.findIndex((entry) => entry.key > cursor);
    const page = start === -1 ? [] : all.slice(start, start + limit);
    const consumed = start === -1 ? all.length : start + page.length;

    return {
      objects: page,
      cursor: consumed < all.length ? (page[page.length - 1]?.key ?? null) : null,
    };
  }

  async copy(from: string, to: string): Promise<WrittenObject> {
    const source = this.resolveKey(from);
    const destination = this.resolveKey(to);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);

    const written = await stat(destination);
    return { key: to, bytes: written.size, checksum: null };
  }

  async move(from: string, to: string): Promise<WrittenObject> {
    // Deliberately copy-then-delete rather than `rename`, even though a rename
    // would be atomic here. The interface's contract is the one every backend
    // can keep, and an object store cannot keep the atomic one — so the local
    // adapter behaving *better* than S3 would let a caller depend on something
    // that breaks the moment the backend changes.
    const written = await this.copy(from, to);
    await this.delete(from);
    return written;
  }

  /** Every file under a directory, as storage keys relative to the root. */
  private async walk(directory: string): Promise<ListedObject[]> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (cause) {
      // A storage root that does not exist yet lists as empty, the same as a
      // bucket with no objects. Creating it here would be a surprising write.
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw cause;
    }

    const found: ListedObject[] = [];
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        found.push(...(await this.walk(absolute)));
        continue;
      }
      if (!entry.isFile()) continue;
      const stats = await stat(absolute);
      found.push({
        key: relative(this.root, absolute).split(sep).join('/'),
        bytes: stats.size,
        modifiedAt: stats.mtime,
        checksum: null,
      });
    }
    return found;
  }

  private async pruneEmptyParents(directory: string): Promise<void> {
    let current = directory;
    while (current !== this.root && current.startsWith(this.root + sep)) {
      try {
        const entries = await readdir(current);
        if (entries.length > 0) return;
        await rm(current, { recursive: false });
      } catch {
        // A directory that is gone, or that another write is repopulating, is
        // not a reason to fail the delete the caller actually asked for.
        return;
      }
      current = dirname(current);
    }
  }

  /**
   * Resolves a key inside the storage root, refusing anything that escapes it.
   * Storage keys reach here from database rows and API params, so path
   * traversal has to be blocked at the boundary rather than trusted upstream.
   */
  private resolveKey(key: string): string {
    assertSafeKey(key);
    const absolute = resolve(this.root, ...key.split('/'));
    if (absolute !== this.root && !absolute.startsWith(this.root + sep)) {
      throw new Error(`Storage key escapes the storage root: ${key}`);
    }
    return absolute;
  }
}
