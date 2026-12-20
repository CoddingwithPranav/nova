/**
 * The header arithmetic behind the artifact content route.
 *
 * Kept as pure functions so the fiddly parts — inclusive range ends, a
 * filename that needs escaping, a zero-byte file — are testable without
 * standing up a Nest application.
 */

/** An inclusive byte range, matching both HTTP and `createReadStream`. */
export interface ResolvedRange {
  start: number;
  end: number;
}

export type RangeResult =
  { kind: 'full' } | { kind: 'partial'; range: ResolvedRange } | { kind: 'unsatisfiable' };

/**
 * Parses a `Range` header against a known size.
 *
 * A multi-range request resolves to `full`: answering it properly means a
 * multipart/byteranges encoder, and serving the whole file instead is both
 * legal and what every client falls back to handling anyway.
 */
export function parseRange(header: string | undefined, size: number): RangeResult {
  if (!header) return { kind: 'full' };

  const match = /^bytes=(.*)$/i.exec(header.trim());
  if (!match) return { kind: 'full' };

  const specs = match[1]!.split(',');
  // More than one range, or none at all: serve the whole thing.
  if (specs.length !== 1) return { kind: 'full' };

  const spec = specs[0]!.trim();
  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (!parts) return { kind: 'unsatisfiable' };

  const [, rawStart, rawEnd] = parts;

  // An empty file can satisfy no range at all.
  if (size === 0) return { kind: 'unsatisfiable' };

  if (rawStart === '') {
    // `bytes=-500` — the *last* 500 bytes.
    if (rawEnd === '') return { kind: 'unsatisfiable' };
    const suffix = Number(rawEnd);
    if (suffix === 0) return { kind: 'unsatisfiable' };
    return { kind: 'partial', range: { start: Math.max(0, size - suffix), end: size - 1 } };
  }

  const start = Number(rawStart);
  if (start >= size) return { kind: 'unsatisfiable' };

  // `bytes=500-` is open-ended; anything past EOF is clamped rather than refused.
  const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (end < start) return { kind: 'unsatisfiable' };

  return { kind: 'partial', range: { start, end } };
}

/**
 * Builds a `Content-Disposition` value per RFC 5987.
 *
 * Both forms are sent: a quote-escaped ASCII `filename` that every client
 * understands, and a percent-encoded `filename*` that carries the real name
 * when it contains characters ASCII cannot.
 */
export function contentDisposition(disposition: 'inline' | 'attachment', filename: string): string {
  const fallback = filename
    // Anything outside printable ASCII, plus the characters that would end the
    // quoted string early.
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_');

  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * An entity tag over the identity, the size and the mtime.
 *
 * Artifact bytes are never rewritten in place by the platform, but a tool that
 * reuses a filename within a job can overwrite them, so the mtime is part of
 * the tag rather than trusting the id alone.
 */
export function etagFor(id: string, size: number, modifiedAt: Date): string {
  return `"${id}-${size.toString(16)}-${modifiedAt.getTime().toString(16)}"`;
}

/**
 * A download must never be served as a type the browser will execute. Forcing
 * `application/octet-stream` on the attachment path, and `nosniff` on both,
 * is what stops a stored `text/html` or `image/svg+xml` artifact running as
 * script on the API's own origin.
 */
export function contentTypeFor(mimeType: string, disposition: 'inline' | 'attachment'): string {
  if (disposition === 'attachment') return 'application/octet-stream';
  return mimeType.trim() === '' ? 'application/octet-stream' : mimeType;
}

/**
 * The types a public share link may render inline — what a phone plays.
 *
 * The shared route needs no session, so anyone holding a leaked link is an
 * anonymous visitor to the API's own origin. `attachment` +
 * `application/octet-stream` was the whole defence against a stored
 * `text/html` or `image/svg+xml` artifact running there as script; a "view
 * inline" switch must not quietly remove it. So the switch is honoured only
 * for these, and everything else — HTML, SVG, PDF, JSON, anything unknown —
 * downloads exactly as before whatever the query says. Exact-match
 * subtypes, not prefixes: `image/svg+xml` starts with `image/` and is script.
 */
const INLINE_SAFE_TYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/x-wav',
  'audio/ogg',
  'audio/webm',
  'audio/flac',
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

/** Whether a stored type may be shown inline to an anonymous holder of a share link. */
export function inlineSafeForSharing(mimeType: string): boolean {
  return INLINE_SAFE_TYPES.has(mimeType.trim().toLowerCase().split(';')[0] ?? '');
}

/** True when the client already holds this exact entity. */
export function isFresh(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === '*') return true;
  return ifNoneMatch
    .split(',')
    .map((tag) => tag.trim().replace(/^W\//, ''))
    .includes(etag);
}
