import type { Readable } from 'node:stream';
import type { ArtifactKind } from '@homelab/shared';

/**
 * The storage contract, and nothing that implements it.
 *
 * Adapters live in `@homelab/storage` rather than here because every package
 * under `tools/` depends on this one, and none of them should pull an object
 * storage SDK into their dependency tree. A tool sees the interface; the apps
 * choose what satisfies it.
 */

/** What a tool gets back after saving a file. */
export interface StoredArtifact {
  /**
   * The artifact's stable id — what a tool should return in its output so a
   * caller can find the file again. Never the storage key: that is an internal
   * address which changes when the backend does.
   */
  id: string;
  filename: string;
  kind: ArtifactKind;
  mimeType: string;
  bytes: number;
  metadata?: Record<string, unknown>;
}

/** An artifact opened for reading, with the facts the caller needs about it. */
export interface OpenedArtifact {
  id: string;
  filename: string;
  mimeType: string;
  bytes: number;
  kind: ArtifactKind;
  /** Consume it or destroy it. */
  stream: Readable;
}

export interface WriteArtifactOptions {
  filename: string;
  kind: ArtifactKind;
  mimeType: string;
  metadata?: Record<string, unknown>;
  /**
   * Refuse to store more than this many bytes.
   *
   * Only meaningful for a stream, where the size is not known before the
   * transfer starts — which is exactly the case that needs a ceiling. The
   * worker applies its own default so a tool that forgets cannot fill the
   * bucket; a tool that knows its output is genuinely large raises it here.
   */
  maxBytes?: number;
}

/** An inclusive byte range, in the same sense as an HTTP `Range` header. */
export interface ByteRange {
  start: number;
  end: number;
}

export interface WriteObjectOptions {
  contentType: string;
  /**
   * Provider-level metadata stored beside the bytes. Values must be ASCII —
   * S3 sends these as HTTP headers, so a unicode filename belongs in the
   * database row, not here.
   */
  metadata?: Record<string, string>;
}

export interface WrittenObject {
  key: string;
  bytes: number;
  /** The provider's entity tag, when it issues one. Verifies a migration copy. */
  checksum: string | null;
}

export interface StoredObjectStat {
  bytes: number;
  modifiedAt: Date;
  checksum: string | null;
}

/** One entry of a listing. The same facts as `stat`, plus the key itself. */
export interface ListedObject {
  key: string;
  bytes: number;
  modifiedAt: Date;
  checksum: string | null;
}

export interface ListObjectsOptions {
  /**
   * How many keys to return at most. Adapters clamp this to their own ceiling
   * (S3 will not return more than 1000 in one response), so a caller must read
   * the page it gets rather than assume it asked small enough.
   */
  limit?: number;
  /** The `cursor` from a previous page. Opaque — never parse it. */
  cursor?: string;
}

export interface ObjectPage {
  objects: ListedObject[];
  /**
   * Null when the listing is complete. Paging is explicit rather than an async
   * iterator because the callers that need it (the reconciler, the migration)
   * want to bound their own work per tick.
   */
  cursor: string | null;
}

export interface DeleteResult {
  key: string;
  deleted: boolean;
  error?: string;
}

/**
 * Every operation is addressed by an opaque object key. Building that key is
 * the caller's job (`objectKeyFor` in `@homelab/storage`), so the layout is one
 * pure function rather than a property each adapter reimplements.
 */
export interface StorageAdapter {
  /**
   * A `Readable` body is uploaded without being buffered, so an artifact may be
   * larger than the process is willing to hold in memory.
   */
  write(key: string, body: Buffer | Readable, options: WriteObjectOptions): Promise<WrittenObject>;
  /**
   * A range may be supplied so a client can seek in a video or read the head of
   * a large text file without transferring the whole thing.
   */
  read(key: string, range?: ByteRange): Promise<Readable>;
  /**
   * Null when the object is not there — an absent file is an ordinary answer,
   * not a fault. Anything else (auth, network, a broken bucket) still throws,
   * which is the distinction a `catch` that returned null would erase.
   */
  stat(key: string): Promise<StoredObjectStat | null>;
  exists(key: string): Promise<boolean>;
  /**
   * Deleting a key whose bytes are already gone succeeds. A row whose object has
   * vanished must still be deletable, or a half-failed write leaves something
   * permanently stuck in the dashboard.
   */
  delete(key: string): Promise<void>;
  /** One round-trip where the provider supports it, rather than N deletes. */
  deleteMany(keys: string[]): Promise<DeleteResult[]>;
  /**
   * Objects under a key prefix, paged.
   *
   * The prefix is matched literally, not as a glob, and a trailing `/` is what
   * makes it a directory rather than a stem — `jobPrefixOf` produces one.
   */
  list(prefix: string, options?: ListObjectsOptions): Promise<ObjectPage>;
  /**
   * Server-side where the provider supports it, so the bytes never travel
   * through this process. Overwrites the destination.
   */
  copy(from: string, to: string): Promise<WrittenObject>;
  /**
   * Copy then delete the source. Not atomic — no object store offers a rename —
   * so a crash between the two leaves both keys present, which is the
   * recoverable direction. Never the direction that loses the only copy.
   */
  move(from: string, to: string): Promise<WrittenObject>;
}

/**
 * Reduces a caller-supplied name to something safe to put in an object key and
 * into a `Content-Disposition` header. Exported because renaming an artifact
 * must reuse it rather than growing a second, subtly different sanitiser.
 */
export function sanitizeFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? 'artifact';
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.length > 0 ? cleaned.slice(0, 200) : 'artifact';
}
