import type { Readable } from 'node:stream';
import {
  limitBytes,
  sanitizeFilename,
  type StorageAdapter,
  type StoredArtifact,
} from '@homelab/tool-sdk';
import { createArtifactId, type ArtifactKind, type ArtifactSource } from '@homelab/shared';
import { objectKeyFor, uploadKeyFor } from './keys.js';

/**
 * The one two-phase artifact write.
 *
 * It used to live inside the worker's `ctx.saveArtifact`, which was fine while
 * a job was the only thing that could produce a file. Uploads made the API a
 * second writer, and a second copy of this would mean the reconciler's
 * four-state contract (`docs/artifacts.md`) depends on two implementations
 * agreeing forever. They would not.
 *
 * Prisma is injected as a narrow store rather than imported: `packages/storage`
 * must not depend on `packages/db`, the same rule `CredentialVault` follows.
 */
export interface ArtifactRowStore {
  createPending(row: {
    id: string;
    jobId: string | null;
    source: ArtifactSource;
    kind: ArtifactKind;
    filename: string;
    storageKey: string;
    mimeType: string;
    backend: string;
    bucket: string;
    metadata: Record<string, unknown> | undefined;
  }): Promise<void>;
  markReady(id: string, bytes: number, checksum: string | null): Promise<void>;
}

export interface ArtifactWriterConfig {
  store: ArtifactRowStore;
  adapter: StorageAdapter;
  backend: string;
  bucket: string;
  /** The ceiling applied when the caller names none. */
  defaultMaxBytes: number;
}

export interface WriteArtifactInput {
  /** The producing job, or null for an upload. */
  jobId: string | null;
  filename: string;
  kind: ArtifactKind;
  mimeType: string;
  metadata?: Record<string, unknown>;
  maxBytes?: number;
}

/**
 * Writes an artifact: row `PENDING`, bytes, row `READY`.
 *
 * Two-phase because an object store write cannot join a database transaction,
 * and pretending otherwise is how orphans happen. Every failure has a defined
 * resting state: a failed upload leaves a PENDING row and no object, a failed
 * promotion leaves a PENDING row whose object is present. Both are things the
 * reconciler can finish. The reverse order — bytes first — leaves bytes nothing
 * records and nothing will ever collect.
 */
export async function writeArtifact(
  config: ArtifactWriterConfig,
  input: WriteArtifactInput,
  data: Buffer | Readable,
): Promise<StoredArtifact> {
  const filename = sanitizeFilename(input.filename);
  // The id is generated up front because it is part of the object key. That is
  // what makes two artifacts of one job with the same filename distinct, and
  // what stops a retry overwriting its own first attempt.
  const artifactId = createArtifactId();
  const source: ArtifactSource = input.jobId === null ? 'UPLOAD' : 'JOB';
  const storageKey =
    input.jobId === null
      ? uploadKeyFor({ artifactId, filename })
      : objectKeyFor({ jobId: input.jobId, artifactId, filename });

  await config.store.createPending({
    id: artifactId,
    jobId: input.jobId,
    source,
    kind: input.kind,
    filename,
    storageKey,
    mimeType: input.mimeType,
    backend: config.backend,
    bucket: config.bucket,
    metadata: input.metadata,
  });

  // A stream goes to the store as a stream. Buffering it here to learn its
  // length would put the whole file in the process heap, which is the thing a
  // screenshot, a rendered PDF, a binary HTTP response and a multipart upload
  // all need not to happen. The size is read back from what actually landed.
  const body = Buffer.isBuffer(data)
    ? data
    : limitBytes(data, input.maxBytes ?? config.defaultMaxBytes, filename);

  const written = await config.adapter.write(storageKey, body, {
    contentType: input.mimeType,
    // Enough to rebuild the row from the bucket alone if it ever came to that.
    // ASCII only — these travel as HTTP headers.
    metadata: { artifactId, ...(input.jobId ? { jobId: input.jobId } : { source }) },
  });

  await config.store.markReady(artifactId, written.bytes, written.checksum);

  return {
    id: artifactId,
    filename,
    kind: input.kind,
    mimeType: input.mimeType,
    bytes: written.bytes,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
}
