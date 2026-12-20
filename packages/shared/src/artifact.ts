import { z } from 'zod';

/**
 * The artifact contract.
 *
 * A file produced by a job. The kind is a coarse bucket chosen by the tool at
 * write time and drives where the bytes land on disk; how the file is *shown*
 * is a separate, finer decision made by `previewKindFor` below. Both live here
 * because the API, the worker and the dashboard must agree on them, and this
 * repo's rule is that a thing is described in exactly one place.
 */

export const artifactKindSchema = z.enum(['IMAGE', 'VIDEO', 'AUDIO', 'TEXT', 'JSON', 'OTHER']);
export type ArtifactKind = z.infer<typeof artifactKindSchema>;

/**
 * Where the bytes came from.
 *
 * `JOB` is the original and still the common case: a tool wrote the file and
 * the owning job answers for it. `UPLOAD` is a file an operator handed to the
 * lab directly, which has no job and never will — see
 * `docs/adr/0020-an-uploaded-file-is-an-artifact-without-a-job.md`. The column
 * exists so the difference is a fact about the row rather than something
 * inferred from a null.
 */
export const artifactSourceSchema = z.enum(['JOB', 'UPLOAD']);
export type ArtifactSource = z.infer<typeof artifactSourceSchema>;

/**
 * A cuid, checked at the edge so a malformed id is a 400 with issues rather
 * than an opaque failure inside Prisma. Artifact ids reach the API from URLs,
 * which is exactly where a traversal attempt would arrive.
 */
export const artifactIdSchema = z
  .string()
  .min(8)
  .max(64)
  .regex(/^[a-z0-9]+$/, 'Not a valid artifact id');

/**
 * Mints an artifact id.
 *
 * The id has to exist before the row does, because it is a segment of the
 * object key — that is what keeps two artifacts of one job with the same
 * filename apart, and what stops a retried job overwriting its own first
 * attempt. Prisma's `@default(cuid())` cannot help there: it produces the id
 * only once the row is being written.
 *
 * Lives beside `artifactIdSchema` so the thing that mints ids and the thing
 * that validates them cannot drift. A UUID would not do — it has hyphens, and
 * the schema above is what every `:id` route param is checked against.
 */
export function createArtifactId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  let id = '';
  for (const byte of bytes) id += byte.toString(36).padStart(2, '0');
  return id.slice(0, 24);
}

/** `storageKey` is deliberately absent — the internal path never leaves the API. */
export const artifactDtoSchema = z.object({
  id: z.string(),
  /** Null for an uploaded file, which has no owning job. */
  jobId: z.string().nullable(),
  source: artifactSourceSchema,
  kind: artifactKindSchema,
  filename: z.string(),
  mimeType: z.string(),
  bytes: z.number().int().nonnegative(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.iso.datetime(),
});
export type ArtifactDto = z.infer<typeof artifactDtoSchema>;

/** The owning job, plus the user it is attributed to. Both may be absent. */
export const artifactJobRefSchema = z.object({
  id: z.string(),
  toolId: z.string(),
  status: z.string(),
  /** Null for a job submitted before ownership was recorded, or by a deleted user. */
  owner: z.object({ id: z.string(), name: z.string(), email: z.string() }).nullable(),
});

/** The run the producing job was a node of, for the Bin's "expires" line and its link. */
export const artifactRunRefSchema = z.object({
  id: z.string(),
  workflowId: z.string(),
  name: z.string(),
  status: z.string(),
  finishedAt: z.iso.datetime().nullable(),
});

export const artifactListItemSchema = artifactDtoSchema.extend({
  /** Null for an uploaded file. */
  job: artifactJobRefSchema.nullable(),
  /** Null for an upload, a manual run or a node test. */
  run: artifactRunRefSchema.nullable(),
  /** The operator pressed Keep: retention never deletes it. */
  kept: z.boolean(),
  /**
   * When retention will delete it — a day after its run failed or was
   * cancelled, a day after a node test — or null when nothing scheduled will.
   * What the Bin shows as "expires in 18 h".
   */
  expiresAt: z.iso.datetime().nullable(),
});
export type ArtifactListItem = z.infer<typeof artifactListItemSchema>;

export const artifactPageSchema = z.object({
  artifacts: z.array(artifactListItemSchema),
  nextCursor: z.string().nullable(),
});
export type ArtifactPage = z.infer<typeof artifactPageSchema>;

export const artifactDetailSchema = artifactListItemSchema.extend({
  /** Kind directory and job id — enough to find the file, never the full key. */
  location: z.string(),
  /** The file's mtime on disk. Null when the bytes are gone. */
  modifiedAt: z.iso.datetime().nullable(),
  /** True when the row survives but its bytes do not. */
  missing: z.boolean(),
});
export type ArtifactDetail = z.infer<typeof artifactDetailSchema>;

export const ARTIFACT_SORT_FIELDS = ['createdAt', 'bytes', 'filename'] as const;

export const listArtifactsQuerySchema = z.object({
  kind: artifactKindSchema.optional(),
  /** Filename substring, case-insensitive. A convenience, not a full-text index. */
  q: z.string().max(200).optional(),
  jobId: z.string().optional(),
  toolId: z.string().optional(),
  source: artifactSourceSchema.optional(),
  /**
   * Only the deliverables: artifacts a run handed to its review gate or its
   * publisher (`metadata.final`), which is what "the finished video" means
   * once the scenes it was cut from are on the same page.
   */
  final: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((value) => value === true || value === 'true')
    .optional(),
  /** Only files the operator pressed Keep on (`metadata.kept`). */
  kept: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((value) => value === true || value === 'true')
    .optional(),
  /**
   * Only the Bin: files of a run that failed or was cancelled, or of a node
   * test, that nothing has kept — everything retention will delete on a
   * clock. Excludes finals and kept files.
   */
  bin: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((value) => value === true || value === 'true')
    .optional(),
  sort: z.enum(ARTIFACT_SORT_FIELDS).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
  take: z.coerce.number().int().min(1).max(200).default(60),
  cursor: z.string().optional(),
});
export type ListArtifactsQuery = z.infer<typeof listArtifactsQuerySchema>;

/**
 * Renaming changes the display name only. The storage key is never touched, so
 * a rename cannot move bytes and cannot break a reference held elsewhere.
 */
export const renameArtifactSchema = z.object({
  filename: z.string().min(1).max(200),
});
export type RenameArtifactInput = z.infer<typeof renameArtifactSchema>;

/**
 * Keep takes a file out of retention's reach — the Bin's one-day clock, the
 * ten-minute sweep after a completed run. Stored as `metadata.kept`, beside
 * `final`, so nothing about the row's shape changes.
 */
export const keepArtifactsSchema = z.object({
  ids: z.array(artifactIdSchema).min(1).max(200),
  kept: z.boolean().default(true),
});
export type KeepArtifactsInput = z.infer<typeof keepArtifactsSchema>;

export const bulkDeleteArtifactsSchema = z.object({
  ids: z.array(artifactIdSchema).min(1).max(200),
});
export type BulkDeleteArtifactsInput = z.infer<typeof bulkDeleteArtifactsSchema>;

// The per-id result shape lives in ./purge.js now: jobs, runs and log entries
// report a bulk deletion the same way, and one contract is the point. It is
// not re-exported here — the barrel exports both modules, and two `export *`
// paths to one name is an ambiguity TypeScript resolves by dropping it.

export const refreshArtifactResultSchema = z.object({
  id: z.string(),
  missing: z.boolean(),
  bytes: z.number().int().nonnegative(),
  modifiedAt: z.iso.datetime().nullable(),
  /** True when the recorded size disagreed with the file and was corrected. */
  reconciled: z.boolean(),
});
export type RefreshArtifactResult = z.infer<typeof refreshArtifactResultSchema>;

// ─── Preview classification ──────────────────────────────────────────────────

/**
 * How the dashboard should show a file. Deliberately finer than `ArtifactKind`:
 * a PDF and a `.docx` are both `OTHER` on disk, but one has a viewer built into
 * every browser and the other has none.
 */
export const PREVIEW_KINDS = ['image', 'video', 'audio', 'pdf', 'text', 'none'] as const;
export type PreviewKind = (typeof PREVIEW_KINDS)[number];

/**
 * Extensions that are text even when the MIME type is not. Tools frequently
 * write `application/octet-stream`, so the extension is the fallback that keeps
 * a `.log` or a `.csv` readable in the browser.
 */
const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'log',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'ndjson',
  'yaml',
  'yml',
  'toml',
  'ini',
  'conf',
  'cfg',
  'env',
  'xml',
  'svg',
  'html',
  'htm',
  'css',
  'scss',
  'js',
  'mjs',
  'cjs',
  'jsx',
  'ts',
  'tsx',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'php',
  'sh',
  'bash',
  'zsh',
  'fish',
  'sql',
  'graphql',
  'gql',
  'proto',
  'diff',
  'patch',
]);

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'avif',
  'bmp',
  'ico',
  'svg',
  'apng',
]);

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'ogv', 'mov', 'm4v', 'avi', 'mkv']);

const AUDIO_EXTENSIONS = new Set([
  'mp3',
  'wav',
  'ogg',
  'oga',
  'flac',
  'm4a',
  'aac',
  'opus',
  'weba',
]);

/** The final extension, lowercased. `archive.tar.gz` yields `gz`. */
export function extensionOf(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * Decides how a file is shown. The MIME type wins when it says something
 * useful; the extension is consulted only when it does not.
 *
 * Archives and office documents resolve to `none` on purpose — rendering them
 * would mean a parser per format, and the honest answer for a file the browser
 * cannot open is its metadata plus a download button.
 */
export function previewKindFor(mimeType: string, filename: string): PreviewKind {
  const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';

  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('text/')) return 'text';
  if (mime === 'application/json' || mime.endsWith('+json')) return 'text';
  if (mime.endsWith('+xml') || mime === 'application/xml') return 'text';
  if (mime === 'application/javascript' || mime === 'application/x-yaml') return 'text';

  // The MIME type was generic (or wrong). Fall back to the name.
  const extension = extensionOf(filename);
  if (extension === 'pdf') return 'pdf';
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio';
  if (TEXT_EXTENSIONS.has(extension)) return 'text';

  return 'none';
}

/**
 * Bytes fetched for a text preview. Past this the viewer shows a truncation
 * banner and points at the download — a log file can be gigabytes, and no
 * amount of DOM makes that readable.
 */
export const TEXT_PREVIEW_MAX_BYTES = 256 * 1024;

/**
 * The coarse bucket for a file the lab did not generate.
 *
 * A tool always names its own `ArtifactKind` — it knows what it wrote. An
 * upload does not come with one, so it is derived here, by the same
 * MIME-then-extension rule `previewKindFor` uses, and for the same reason:
 * browsers and tools both mislabel, and the extension is the honest fallback.
 *
 * `JSON` is deliberately preferred over `TEXT` for JSON, matching what the
 * tools that write both already choose.
 */
export function artifactKindFor(mimeType: string, filename: string): ArtifactKind {
  const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  const extension = extensionOf(filename);

  if (mime === 'application/json' || mime.endsWith('+json')) return 'JSON';
  if (mime.startsWith('image/')) return 'IMAGE';
  if (mime.startsWith('video/')) return 'VIDEO';
  if (mime.startsWith('audio/')) return 'AUDIO';
  if (mime.startsWith('text/')) return 'TEXT';

  if (extension === 'json' || extension === 'jsonl' || extension === 'ndjson') return 'JSON';
  if (IMAGE_EXTENSIONS.has(extension)) return 'IMAGE';
  if (VIDEO_EXTENSIONS.has(extension)) return 'VIDEO';
  if (AUDIO_EXTENSIONS.has(extension)) return 'AUDIO';
  if (TEXT_EXTENSIONS.has(extension)) return 'TEXT';

  return 'OTHER';
}
