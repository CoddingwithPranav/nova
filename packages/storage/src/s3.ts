import type { Readable } from 'node:stream';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type {
  ByteRange,
  DeleteResult,
  ListObjectsOptions,
  ObjectPage,
  StorageAdapter,
  StoredObjectStat,
  WriteObjectOptions,
  WrittenObject,
} from '@homelab/tool-sdk';
import { assertSafeKey, assertSafePrefix } from './keys.js';
import type { S3StorageConfig } from './config.js';

/** `DeleteObjects` accepts at most 1000 keys in one request. */
const DELETE_BATCH = 1000;

/** `ListObjectsV2` will not return more than this however much we ask for. */
const LIST_MAX = 1000;

/**
 * Objects in any S3-compatible store.
 *
 * This talks the S3 API rather than a vendor SDK, which is the whole reason the
 * backend is replaceable: MinIO, AWS S3, Cloudflare R2, Backblaze B2, Garage and
 * SeaweedFS all answer these same six calls. Nothing above this file knows which
 * one is on the other end.
 */
export class S3StorageAdapter implements StorageAdapter {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: S3StorageConfig, client?: S3Client) {
    this.bucket = config.S3_BUCKET;
    this.client =
      client ??
      new S3Client({
        region: config.S3_REGION,
        // Absent for real AWS, where the SDK derives the endpoint from region.
        ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT } : {}),
        // MinIO, Garage and SeaweedFS serve buckets as a path segment; AWS and
        // R2 use a virtual host. Getting this wrong looks like a DNS failure.
        forcePathStyle: config.S3_FORCE_PATH_STYLE,
        credentials: {
          accessKeyId: config.S3_ACCESS_KEY_ID,
          secretAccessKey: config.S3_SECRET_ACCESS_KEY,
        },
        // The SDK's own default is no timeout at all, on either the connect or
        // the socket — a stale keep-alive connection or a DNS blip inside the
        // compose network hangs a stat/read forever rather than erroring, and
        // every artifact route depends on one of those two calls. A Files
        // page, a Review attachment and a mini app all read through this one
        // client, so this one fix covers all three.
        requestHandler: new NodeHttpHandler({
          connectionTimeout: 10_000,
          requestTimeout: 5 * 60_000,
        }),
      });
  }

  async write(
    key: string,
    body: Buffer | Readable,
    options: WriteObjectOptions,
  ): Promise<WrittenObject> {
    assertSafeKey(key);
    const common = {
      Bucket: this.bucket,
      Key: key,
      ContentType: options.contentType,
      ...(options.metadata ? { Metadata: options.metadata } : {}),
    };

    if (Buffer.isBuffer(body)) {
      // A known-length buffer needs no multipart machinery; one PUT is both
      // fewer round-trips and atomic from a reader's point of view.
      const result = await this.client.send(
        new PutObjectCommand({ ...common, Body: body, ContentLength: body.byteLength }),
      );
      return { key, bytes: body.byteLength, checksum: unquote(result.ETag) };
    }

    // A stream has no length up front, so it goes up in parts. `Upload` handles
    // the part sizing, the concurrency limit and the backpressure, which is
    // what keeps a multi-gigabyte artifact from being buffered in memory.
    const upload = new Upload({
      client: this.client,
      params: { ...common, Body: body },
      queueSize: 4,
      partSize: 8 * 1024 * 1024,
      leavePartsOnError: false,
    });
    const result = await upload.done();

    // `Upload` does not report the byte count, and the multipart ETag is not a
    // whole-object hash, so the size is read back from the store.
    const written = await this.stat(key);
    return { key, bytes: written?.bytes ?? 0, checksum: unquote(result.ETag) };
  }

  async read(key: string, range?: ByteRange): Promise<Readable> {
    assertSafeKey(key);
    const result = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        // HTTP ranges are inclusive at both ends, and so is ByteRange.
        ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
      }),
    );
    if (!result.Body) throw new Error(`Object has no body: ${key}`);
    // In Node the SDK hands back an IncomingMessage, which is a Readable. The
    // caller pipes it straight to the response — it is never buffered here.
    return result.Body as Readable;
  }

  async stat(key: string): Promise<StoredObjectStat | null> {
    assertSafeKey(key);
    try {
      const result = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        bytes: result.ContentLength ?? 0,
        modifiedAt: result.LastModified ?? new Date(0),
        checksum: unquote(result.ETag),
      };
    } catch (cause) {
      if (isNotFound(cause)) return null;
      throw cause;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(key)) !== null;
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    // S3 treats deleting an absent key as success, which is the idempotence the
    // interface asks for — no existence check needed.
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async deleteMany(keys: string[]): Promise<DeleteResult[]> {
    if (keys.length === 0) return [];
    keys.forEach((key) => assertSafeKey(key));

    const results: DeleteResult[] = [];
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const batch = keys.slice(i, i + DELETE_BATCH);
      const result = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: false },
        }),
      );

      for (const deleted of result.Deleted ?? []) {
        if (deleted.Key) results.push({ key: deleted.Key, deleted: true });
      }
      // A partial failure is reported per key rather than thrown, so one
      // unremovable object cannot abandon the rest of a bulk delete.
      for (const failure of result.Errors ?? []) {
        if (failure.Key) {
          results.push({ key: failure.Key, deleted: false, error: failure.Message ?? failure.Code });
        }
      }
    }
    return results;
  }

  async list(prefix: string, options: ListObjectsOptions = {}): Promise<ObjectPage> {
    assertSafePrefix(prefix);
    const result = await this.client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        MaxKeys: Math.min(Math.max(1, options.limit ?? LIST_MAX), LIST_MAX),
        ...(options.cursor ? { ContinuationToken: options.cursor } : {}),
      }),
    );

    return {
      objects: (result.Contents ?? [])
        // A key is optional in the response type but never absent in practice;
        // dropping the impossible case beats asserting it away.
        .filter((entry): entry is typeof entry & { Key: string } => typeof entry.Key === 'string')
        .map((entry) => ({
          key: entry.Key,
          bytes: entry.Size ?? 0,
          modifiedAt: entry.LastModified ?? new Date(0),
          checksum: unquote(entry.ETag),
        })),
      // `IsTruncated` is the authority on whether more remain — a full page is
      // not the same thing, and a token is sometimes returned regardless.
      cursor: result.IsTruncated ? (result.NextContinuationToken ?? null) : null,
    };
  }

  async copy(from: string, to: string): Promise<WrittenObject> {
    assertSafeKey(from);
    assertSafeKey(to);
    // The store copies server-side, so the bytes never enter this process — the
    // reason `copy` exists on the interface rather than being read-then-write.
    // CopySource is a path, so the key needs URI encoding while the slashes
    // that structure it do not.
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: to,
        CopySource: `${this.bucket}/${from.split('/').map(encodeURIComponent).join('/')}`,
      }),
    );

    // The copy's ETag is reported by the operation, but reading it back is what
    // makes the byte count honest for a multipart source, whose ETag is not a
    // whole-object hash.
    const written = await this.stat(to);
    return { key: to, bytes: written?.bytes ?? 0, checksum: written?.checksum ?? null };
  }

  async move(from: string, to: string): Promise<WrittenObject> {
    const written = await this.copy(from, to);
    // Only after the copy is known to have landed. A crash here leaves both
    // keys, which a reconciler can settle; the other order can lose the object.
    await this.delete(from);
    return written;
  }
}

/** ETags arrive quoted; the quotes are not part of the value. */
function unquote(etag: string | undefined): string | null {
  return etag ? etag.replace(/^"|"$/g, '') : null;
}

/**
 * `HeadObject` answers 404 with an empty body, so the SDK cannot always name the
 * error — hence checking the status code as well as the error name.
 */
function isNotFound(cause: unknown): boolean {
  const error = cause as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    error?.name === 'NotFound' ||
    error?.name === 'NoSuchKey' ||
    error?.$metadata?.httpStatusCode === 404
  );
}
