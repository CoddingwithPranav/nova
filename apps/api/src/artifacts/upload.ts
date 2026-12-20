import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import type { Request } from 'express';
import busboy from 'busboy';
import type { Readable } from 'node:stream';
import { artifactKindFor, extensionOf, type ArtifactKind } from '@homelab/shared';

/**
 * Multipart, parsed on this route only.
 *
 * `main.ts` attaches `express.json` and `express.urlencoded` by hand — around
 * Better Auth, which needs the raw stream — and neither touches
 * `multipart/form-data`, so the request body is still unread here. A global
 * multer would have to be threaded through that same arrangement to reach one
 * endpoint; busboy on the request is the smaller thing.
 *
 * The file is never buffered: the part's own stream is handed to
 * `writeArtifact`, which streams it into the bucket. That is what keeps a
 * gigabyte upload from being a gigabyte of API heap.
 */

/** Types a browser sends when it does not recognise the file. Never trusted. */
const GENERIC_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream']);

const EXTENSION_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  opus: 'audio/opus',
  pdf: 'application/pdf',
  json: 'application/json',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
};

/**
 * The type to record for an uploaded file.
 *
 * The browser's declared type wins when it says something; when it says
 * `application/octet-stream` — which is what Chrome sends for a `.webp` on some
 * platforms and for anything it has no mapping for — the extension decides.
 * Recording `octet-stream` would make the file unpreviewable forever, since the
 * content route serves the stored type.
 */
export function uploadMimeType(declared: string, filename: string): string {
  const clean = declared.toLowerCase().split(';')[0]?.trim() ?? '';
  if (!GENERIC_TYPES.has(clean)) return clean;
  return EXTENSION_TYPES[extensionOf(filename)] ?? 'application/octet-stream';
}

export interface UploadedPart {
  filename: string;
  mimeType: string;
  kind: ArtifactKind;
  stream: Readable;
}

/**
 * Resolves with the first file part, its stream not yet consumed.
 *
 * Deliberately one file per request. A multi-file form would have to either
 * buffer the later parts while the first uploads, or upload them in series
 * behind one HTTP response that cannot report partial success. The picker
 * issues one request per file instead, which also gives it per-file progress.
 */
export function readUploadPart(request: Request, maxBytes: number): Promise<UploadedPart> {
  return new Promise((resolve, reject) => {
    let parser: busboy.Busboy;
    try {
      parser = busboy({
        headers: request.headers,
        limits: { files: 1, fileSize: maxBytes, fields: 8 },
      });
    } catch (cause) {
      reject(new BadRequestException(`Not a multipart upload: ${(cause as Error).message}`));
      return;
    }

    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      request.unpipe(parser);
      reject(error);
    };

    parser.on('file', (_name, stream, info) => {
      if (settled) {
        stream.resume();
        return;
      }
      const filename = info.filename?.trim();
      if (!filename) {
        stream.resume();
        fail(new BadRequestException('The uploaded part has no filename.'));
        return;
      }

      // busboy truncates at the limit rather than erroring, so the flag has to
      // be watched: without this a file over the cap is stored silently
      // truncated, which is worse than a refusal.
      stream.on('limit', () => {
        stream.destroy(
          new PayloadTooLargeException(
            `"${filename}" is larger than the ${Math.floor(maxBytes / (1024 * 1024))} MB upload limit.`,
          ),
        );
      });

      const mimeType = uploadMimeType(info.mimeType ?? '', filename);
      settled = true;
      resolve({ filename, mimeType, kind: artifactKindFor(mimeType, filename), stream });
    });

    parser.on('error', (cause) => fail(cause as Error));
    parser.on('close', () => {
      if (!settled) fail(new BadRequestException('No file was included in the upload.'));
    });

    request.pipe(parser);
  });
}
