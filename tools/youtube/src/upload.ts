import { Transform } from 'node:stream';
import { ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { assertOk, UPLOAD_API } from './client.js';

/**
 * YouTube's resumable upload protocol, by hand.
 *
 * `googleapis` would seem to be the obvious way to do this and is the wrong
 * one twice over: it opens its own sockets, so every call leaves the guarded
 * client, and its `media.body` stream path is **not** the resumable protocol —
 * it retries badly on large files, which is the only case that matters here.
 *
 * The protocol itself is about sixty lines:
 *
 * 1. `POST …?uploadType=resumable` with the metadata and
 *    `X-Upload-Content-Length`. The reply's `Location` header is a session URI.
 * 2. `PUT` the bytes to that URI. `201` means done.
 * 3. If that fails partway, `PUT` an empty body whose `Content-Range` names the total size with an
 *    unknown range
 *    and read the `Range` header to learn how many bytes arrived, then send the
 *    rest.
 *
 * The whole file is never in memory: step 2 streams straight from object
 * storage, and a resume re-opens the artifact and skips forward.
 */

export interface UploadInput {
  metadata: Record<string, unknown>;
  artifactId: string;
  mimeType: string;
  totalBytes: number;
  accessToken: string;
  onProgress(percent: number, message: string): Promise<void>;
}

/** One resume attempt. A second would mean something other than a blip. */
const RESUME_ATTEMPTS = 1;

export async function resumableUpload(
  ctx: ToolContext,
  input: UploadInput,
): Promise<Record<string, unknown>> {
  const sessionUri = await openSession(ctx, input);
  await input.onProgress(20, 'Uploading the video');

  let offset = 0;

  for (let attempt = 0; attempt <= RESUME_ATTEMPTS; attempt += 1) {
    try {
      return await sendBytes(ctx, input, sessionUri, offset);
    } catch (error) {
      // A permanent failure is the request being wrong — a rejected token, a
      // refused video. Resuming sends the same wrong request again.
      if (error instanceof ToolPermanentError || attempt === RESUME_ATTEMPTS) throw error;

      const received = await queryOffset(ctx, sessionUri, input);
      if (received === null) throw error;

      offset = received;
      await input.onProgress(
        25,
        `Resuming from ${Math.round((offset / input.totalBytes) * 100)}%`,
      );
    }
  }

  throw new ToolTransientError('The upload could not be completed.');
}

/** Step 1: the metadata, and a session URI to send the bytes to. */
async function openSession(ctx: ToolContext, input: UploadInput): Promise<string> {
  const response = await ctx.http.request(
    `${UPLOAD_API}/videos?uploadType=resumable&part=snippet,status`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${input.accessToken}`,
        'content-type': 'application/json; charset=UTF-8',
        // Declared up front so YouTube can reject an over-sized upload before
        // a byte of it is sent.
        'x-upload-content-length': String(input.totalBytes),
        'x-upload-content-type': input.mimeType,
      },
      body: JSON.stringify(input.metadata),
      signal: ctx.signal,
      timeoutMs: 60_000,
      maxResponseBytes: 1024 * 1024,
      // The session URI arrives as a `Location` header on a 200. Following a
      // redirect here would consume it.
      maxRedirects: 0,
    },
  );

  if (response.status !== 200) {
    let payload: unknown = null;
    try {
      payload = JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8'));
    } catch {
      // assertOk copes with a null payload.
    }
    assertOk(response.status, payload, 'videos.insert');
    throw new ToolTransientError(`YouTube would not start the upload (${response.status})`);
  }

  const location = response.headers['location'];
  if (!location) {
    throw new ToolTransientError('YouTube started an upload but returned no session URI.');
  }
  return location;
}

/** Step 2: the bytes, streamed from object storage. */
async function sendBytes(
  ctx: ToolContext,
  input: UploadInput,
  sessionUri: string,
  offset: number,
): Promise<Record<string, unknown>> {
  const artifact = await ctx.readArtifact(input.artifactId);
  const body = offset > 0 ? artifact.stream.pipe(skip(offset)) : artifact.stream;

  const response = await ctx.http.request(sessionUri, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${input.accessToken}`,
      'content-type': input.mimeType,
      'content-length': String(input.totalBytes - offset),
      // Only sent when resuming: on a fresh upload the range is the whole file
      // and stating it adds nothing.
      ...(offset > 0
        ? { 'content-range': `bytes ${offset}-${input.totalBytes - 1}/${input.totalBytes}` }
        : {}),
    },
    body,
    signal: ctx.signal,
    // Two hours. A 2 GB video over a domestic uplink is genuinely this slow,
    // and the tool's own timeout is the real ceiling.
    timeoutMs: 7_200_000,
    maxResponseBytes: 4 * 1024 * 1024,
    maxRedirects: 0,
  });

  const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
  let payload: unknown = null;
  try {
    payload = raw ? JSON.parse(raw) : null;
  } catch {
    // Handled below by the status check.
  }

  // 200 and 201 are both success — the protocol documents 201, and 200 turns
  // up in practice for a video that was already fully received.
  if (response.status === 200 || response.status === 201) {
    if (payload === null || typeof payload !== 'object') {
      throw new ToolTransientError('YouTube accepted the upload but described nothing.');
    }
    return payload as Record<string, unknown>;
  }

  // 308 means "keep going" and should not appear for a single-request upload;
  // treating it as transient lets the resume path handle it.
  if (response.status === 308) {
    throw new ToolTransientError('The upload was interrupted before YouTube had all of it.');
  }

  assertOk(response.status, payload, 'videos.insert');
  throw new ToolTransientError(`YouTube answered ${response.status} during the upload.`);
}

/**
 * Step 3: how many bytes actually arrived.
 *
 * An empty `PUT` whose `Content-Range` states the total and an unknown range. YouTube answers 308 with
 * a `Range: bytes=0-N` header naming the last byte it holds. Anything else and
 * the session is gone, so there is nothing to resume onto.
 */
async function queryOffset(
  ctx: ToolContext,
  sessionUri: string,
  input: UploadInput,
): Promise<number | null> {
  try {
    const response = await ctx.http.request(sessionUri, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${input.accessToken}`,
        'content-range': `bytes */${input.totalBytes}`,
        'content-length': '0',
      },
      signal: ctx.signal,
      timeoutMs: 60_000,
      maxResponseBytes: 64 * 1024,
      maxRedirects: 0,
    });

    if (response.status !== 308) return null;
    return parseReceivedBytes(response.headers['range']);
  } catch {
    return null;
  }
}

/** `bytes=0-524287` → 524288, the offset to resume from. */
export function parseReceivedBytes(range: string | undefined): number | null {
  if (!range) return 0;
  const match = /bytes=(\d+)-(\d+)/.exec(range);
  if (!match) return null;
  // The header names the last byte held, and the next byte to send is one
  // past it. Off by one here silently corrupts the file.
  return Number(match[2]) + 1;
}

/** Discards the first `count` bytes of a stream, for a resumed upload. */
export function skip(count: number): Transform {
  let remaining = count;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (remaining <= 0) {
        callback(null, chunk);
        return;
      }
      if (chunk.length <= remaining) {
        remaining -= chunk.length;
        callback();
        return;
      }
      const kept = chunk.subarray(remaining);
      remaining = 0;
      callback(null, kept);
    },
  });
}

/** Uploads a thumbnail. A plain media upload — no session, no protocol. */
export async function uploadThumbnail(
  ctx: ToolContext,
  input: { videoId: string; artifactId: string; accessToken: string },
): Promise<void> {
  const artifact = await ctx.readArtifact(input.artifactId);
  const original = await readAll(artifact.stream);

  // YouTube's own limit. Gemini's thumbnails come back around 3 MB, and for
  // a week every template's thumbnail failed on it and every video went out
  // with the frame YouTube picked. Re-encoded here rather than refused.
  const image = original.length > THUMBNAIL_MAX_BYTES ? await fitThumbnail(original) : original;
  const mimeType = image === original ? artifact.mimeType : 'image/jpeg';
  if (image !== original) {
    ctx.logger.info(
      `Re-encoded the thumbnail from ${megabytesOf(original.length)} MB to ${megabytesOf(image.length)} MB for YouTube's 2 MB limit`,
    );
  }

  const response = await ctx.http.request(
    `${UPLOAD_API}/thumbnails/set?videoId=${encodeURIComponent(input.videoId)}&uploadType=media`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${input.accessToken}`,
        'content-type': mimeType,
        'content-length': String(image.length),
      },
      body: image,
      signal: ctx.signal,
      timeoutMs: 120_000,
      maxResponseBytes: 1024 * 1024,
    },
  );

  if (response.status >= 200 && response.status < 300) return;

  let payload: unknown = null;
  try {
    payload = JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8'));
  } catch {
    // assertOk copes.
  }

  // The usual cause, and one no error message from Google explains.
  if (response.status === 403) {
    throw new ToolPermanentError(
      'YouTube refused the thumbnail. Custom thumbnails require a verified channel.',
      undefined,
      {
        remediation:
          'Verify the channel at youtube.com/verify, then run this node again. The video itself uploaded successfully.',
      },
    );
  }

  assertOk(response.status, payload, 'thumbnails.set');
}

const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;

/**
 * A JPEG under YouTube's 2 MB, at the largest size and quality that fits.
 *
 * YouTube shows a thumbnail at 1280 on its longest side at most, so that is
 * the ceiling; quality steps down until it fits, and the side only shrinks if
 * even quality 60 does not. Never fails on a picture sharp can read.
 */
export async function fitThumbnail(image: Buffer): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  for (const side of [1280, 960]) {
    for (const quality of [88, 80, 70, 60]) {
      const encoded = await sharp(image)
        .rotate()
        .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer();
      if (encoded.length <= THUMBNAIL_MAX_BYTES) return encoded;
    }
  }
  throw new ToolPermanentError('The thumbnail could not be brought under YouTube\'s 2 MB limit.', undefined, {
    remediation: 'Use a smaller image, or put a Thumbnail Builder node before this one.',
  });
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks);
}

function megabytesOf(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}
