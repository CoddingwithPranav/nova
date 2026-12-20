import type { ApprovalFile } from './provider.js';

/**
 * What Discord will actually carry, and what to do about the rest.
 *
 * **Files are pushed, never linked.** A homelab has no public URL — `API_URL`
 * is localhost — so a link to `/artifacts/:id/content` would be unreachable
 * from a reviewer's Discord client, and a signed MinIO URL points at
 * `localhost:9100`, which is worse because it looks like it should work. The
 * bot uploads the bytes instead, and nothing needs to be exposed.
 *
 * The consequence is a hard ceiling. A 20-minute lofi MP4 is 60–100 MB against
 * a default limit of 10 MB, so an oversized file is the *normal* case for the
 * workflow this was built for, not an edge case — which is why it produces a
 * preview rather than an error.
 */

/**
 * Discord's per-message upload limit by server boost tier, in bytes.
 *
 * Configurable because the limit is a property of the *server*, not of the
 * API, and a boosted one really does accept 50 MB — refusing to use it would
 * mean generating previews nobody needed.
 */
export const DISCORD_LIMITS = {
  none: 10 * 1024 * 1024,
  tier2: 50 * 1024 * 1024,
  tier3: 100 * 1024 * 1024,
} as const;

export const DEFAULT_UPLOAD_LIMIT = DISCORD_LIMITS.none;

/**
 * Discord renders these inline, so the reviewer sees the thing rather than a
 * filename they have to download to judge.
 */
export function rendersInline(mimeType: string): boolean {
  return (
    mimeType.startsWith('image/') ||
    mimeType.startsWith('video/') ||
    mimeType.startsWith('audio/')
  );
}

export type Disposition =
  /** Send the file as-is. */
  | { kind: 'attach' }
  /** Too big: send a generated stand-in, and say so. */
  | { kind: 'preview'; reason: string }
  /** Too big and no stand-in is possible. Named in the message, not sent. */
  | { kind: 'describe'; reason: string };

/**
 * How to deliver one file.
 *
 * A file with no `preview` thunk cannot be shrunk — a PDF, a JSON blob — so it
 * is described rather than sent. Describing is deliberately not failing: a
 * review that arrives with four of five attachments and a note about the fifth
 * is still reviewable, and failing the workflow over a delivery detail would
 * throw away everything upstream of the gate.
 */
export function dispositionFor(file: ApprovalFile, limitBytes: number): Disposition {
  if (file.bytes <= limitBytes) return { kind: 'attach' };

  const reason = `${formatBytes(file.bytes)} is over Discord's ${formatBytes(limitBytes)} limit`;
  return file.preview ? { kind: 'preview', reason } : { kind: 'describe', reason };
}

/** Sizes as a person reads them, for a message a person reads. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * Discord accepts at most ten attachments on a message.
 *
 * Trimmed rather than rejected, for the same reason an oversized file is
 * previewed: the review is worth more than the completeness of its gallery,
 * and the message names what was left out.
 */
export const MAX_ATTACHMENTS = 10;

export function splitForMessage<T>(files: readonly T[]): { send: T[]; omitted: number } {
  return {
    send: files.slice(0, MAX_ATTACHMENTS),
    omitted: Math.max(0, files.length - MAX_ATTACHMENTS),
  };
}
