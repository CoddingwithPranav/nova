import { Readable } from 'node:stream';

/**
 * A `multipart/form-data` body that streams its file part.
 *
 * Written by hand rather than with `FormData`, because the point is that the
 * audio is never resident: `FormData` and `Blob` want the bytes in memory, and
 * a 90-minute recording is exactly the case this node exists to handle. Here
 * the file arrives from object storage as a stream and leaves as one, and the
 * only thing buffered is a few hundred bytes of headers.
 */

export interface FilePart {
  field: string;
  filename: string;
  contentType: string;
  stream: Readable;
}

export interface MultipartBody {
  contentType: string;
  stream: Readable;
}

export function buildMultipart(
  fields: Record<string, string | undefined>,
  file: FilePart,
): MultipartBody {
  // 24 hex characters of randomness. A boundary that appeared in the payload
  // would truncate the upload silently, and guessing it is not something an
  // attacker can do from outside.
  const boundary = `----homelab${randomHex(24)}`;

  const preamble = Object.entries(fields)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(
      ([name, value]) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    )
    .join('');

  const fileHeader =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${file.field}"; filename="${escapeQuotes(file.filename)}"\r\n` +
    `Content-Type: ${file.contentType}\r\n\r\n`;

  const epilogue = `\r\n--${boundary}--\r\n`;

  async function* parts(): AsyncGenerator<Buffer> {
    yield Buffer.from(preamble + fileHeader, 'utf8');
    for await (const chunk of file.stream) {
      yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    }
    yield Buffer.from(epilogue, 'utf8');
  }

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    stream: Readable.from(parts()),
  };
}

function escapeQuotes(value: string): string {
  return value.replace(/"/g, '');
}

function randomHex(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length);
}
