import { previewKindFor, type ArtifactKind } from '@homelab/shared';

/**
 * Deciding what a response *is*, so the node knows whether to parse it, hand
 * back text, or stream it into object storage.
 *
 * Pure and separate from the tool so every branch can be asserted directly —
 * this is where a wrong guess turns a 40 MB PDF into a corrupted string.
 */

export type ResponseShape = 'json' | 'text' | 'binary';

/** Content types that are text even though they are not `text/*`. */
const TEXT_LIKE = [
  /^application\/json$/,
  /^application\/[\w.+-]+\+json$/,
  /^application\/xml$/,
  /^application\/[\w.+-]+\+xml$/,
  /^application\/javascript$/,
  /^application\/x-www-form-urlencoded$/,
  /^application\/x-yaml$/,
  /^application\/yaml$/,
  /^application\/graphql$/,
];

export function contentTypeOf(headers: Record<string, string>): string {
  // Header names arrive lowercased from the client, but a caller constructing
  // this by hand should not have to know that.
  const raw =
    headers['content-type'] ??
    headers['Content-Type'] ??
    '';
  return raw.split(';')[0]!.trim().toLowerCase();
}

export function charsetOf(headers: Record<string, string>): string {
  const raw = headers['content-type'] ?? headers['Content-Type'] ?? '';
  const match = /charset=([^;]+)/i.exec(raw);
  return (match?.[1] ?? 'utf-8').trim().toLowerCase().replace(/["']/g, '');
}

/**
 * What to do with the body.
 *
 * `responseType: 'auto'` is the default because a tool that always parsed JSON
 * would break on a PDF and one that never did would make every JSON API a
 * two-node workflow.
 */
export function shapeOf(contentType: string): ResponseShape {
  if (!contentType) {
    // No declared type. Treating an undeclared body as binary is the safe
    // direction: the worst case is an artifact the operator did not want,
    // rather than a truncated string that silently loses bytes.
    return 'binary';
  }
  if (contentType === 'application/json' || /^application\/[\w.+-]+\+json$/.test(contentType)) {
    return 'json';
  }
  if (contentType.startsWith('text/') || TEXT_LIKE.some((pattern) => pattern.test(contentType))) {
    return 'text';
  }
  return 'binary';
}

/** Maps a MIME type onto the artifact kinds the Files view knows about. */
export function artifactKindFor(contentType: string): ArtifactKind {
  if (contentType.startsWith('image/')) return 'IMAGE';
  if (contentType.startsWith('video/')) return 'VIDEO';
  if (contentType.startsWith('audio/')) return 'AUDIO';
  if (contentType === 'application/json') return 'JSON';
  if (contentType.startsWith('text/')) return 'TEXT';
  return 'OTHER';
}

/**
 * A filename for a stored response.
 *
 * `Content-Disposition` wins when the server sent one, because it is the
 * server's own name for the file. Otherwise the URL path is used, and a
 * URL ending in `/` gets an extension guessed from the content type — the
 * alternative being a bucket full of files called "download".
 */
export function filenameFor(
  url: string,
  headers: Record<string, string>,
  contentType: string,
): string {
  const disposition = headers['content-disposition'] ?? '';

  // RFC 5987 form first: it carries the unicode name, where the plain
  // `filename=` is limited to ASCII and is what a server falls back to.
  const extended = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(disposition);
  if (extended?.[1]) {
    try {
      return decodeURIComponent(extended[1].trim().replace(/["']/g, ''));
    } catch {
      // A malformed encoding is not worth failing a download over.
    }
  }

  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  if (plain?.[1]) return plain[1].trim();

  try {
    const path = new URL(url).pathname;
    const last = path.split('/').filter(Boolean).pop();
    if (last) return last;
  } catch {
    // Not a parseable URL: fall through to the generic name.
  }

  return `download${extensionFor(contentType)}`;
}

function extensionFor(contentType: string): string {
  const known: Record<string, string> = {
    'application/json': '.json',
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'application/gzip': '.gz',
    'text/plain': '.txt',
    'text/html': '.html',
    'text/csv': '.csv',
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'video/mp4': '.mp4',
    'audio/mpeg': '.mp3',
  };
  if (known[contentType]) return known[contentType];

  // `application/vnd.foo+zip` → `.zip`, `image/heic` → `.heic`. Better than
  // nothing, and never worse than a name with no extension at all.
  const subtype = contentType.split('/')[1];
  if (!subtype) return '';
  const suffix = subtype.includes('+') ? subtype.split('+').pop()! : subtype;
  return /^[a-z0-9]{1,8}$/.test(suffix) ? `.${suffix}` : '';
}

/** Whether the dashboard will be able to show this inline. */
export function isPreviewable(contentType: string, filename: string): boolean {
  return previewKindFor(contentType, filename) !== 'none';
}
