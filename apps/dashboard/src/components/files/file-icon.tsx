'use client';

import {
  Archive,
  Braces,
  FileAudio,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileType,
  FileVideo,
  File as FileIconBase,
  type LucideIcon,
} from 'lucide-react';
import { extensionOf, previewKindFor, type ArtifactKind } from '@homelab/shared';

/**
 * The glyph for a file.
 *
 * Chosen from the extension first, because that is what a person recognises —
 * `ArtifactKind` puts a `.zip` and a `.docx` in the same bucket, and the icon
 * is exactly where that distinction is worth making.
 */

const ARCHIVE_EXTENSIONS = new Set(['zip', 'rar', '7z', 'gz', 'tar', 'bz2', 'xz', 'zst']);
const SHEET_EXTENSIONS = new Set(['xlsx', 'xls', 'csv', 'tsv', 'ods']);
const DOC_EXTENSIONS = new Set(['docx', 'doc', 'odt', 'rtf', 'pptx', 'ppt', 'odp']);
const CODE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'mjs',
  'cjs',
  'jsx',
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
  'sql',
  'html',
  'css',
  'scss',
  'yaml',
  'yml',
  'toml',
  'xml',
]);

export function iconForFile(filename: string, mimeType: string): LucideIcon {
  const extension = extensionOf(filename);

  if (ARCHIVE_EXTENSIONS.has(extension)) return Archive;
  if (SHEET_EXTENSIONS.has(extension)) return FileSpreadsheet;
  if (DOC_EXTENSIONS.has(extension)) return FileType;
  if (extension === 'json' || extension === 'jsonl' || extension === 'ndjson') return Braces;
  if (CODE_EXTENSIONS.has(extension)) return FileCode;

  switch (previewKindFor(mimeType, filename)) {
    case 'image':
      return FileImage;
    case 'video':
      return FileVideo;
    case 'audio':
      return FileAudio;
    case 'pdf':
      return FileType;
    case 'text':
      return FileText;
    default:
      return FileIconBase;
  }
}

/**
 * The accent a kind carries. Deliberately drawn from the telemetry palette,
 * not the job-state colours — a file type is not a state, and reusing the
 * state colours here would make a green file look like a passing job.
 */
export const KIND_ACCENT: Record<ArtifactKind, string> = {
  IMAGE: 'text-trace-gpu',
  VIDEO: 'text-trace-cpu',
  AUDIO: 'text-trace-memory',
  TEXT: 'text-text-dim',
  JSON: 'text-signal',
  OTHER: 'text-text-faint',
};

export function FileGlyph({
  filename,
  mimeType,
  kind,
  size = 16,
  className,
}: {
  filename: string;
  mimeType: string;
  kind: ArtifactKind;
  size?: number;
  className?: string;
}) {
  const Icon = iconForFile(filename, mimeType);
  return (
    <Icon size={size} strokeWidth={1.75} aria-hidden className={className ?? KIND_ACCENT[kind]} />
  );
}
