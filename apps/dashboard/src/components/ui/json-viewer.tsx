'use client';

import { useMemo, useState } from 'react';
import clsx from 'clsx';
import {
  Braces,
  Brackets,
  Check,
  ChevronRight,
  CircleSlash,
  Copy,
  Download,
  ExternalLink,
  FileDown,
  Hash,
  ToggleLeft,
  Type,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import { AudioPlayer } from '@/components/ui/audio-player';

/**
 * Any JSON value, rendered as something readable.
 *
 * Distinct from `flow/json-tree.tsx`, which walks a *server-built* tree so the
 * binding picker can offer canonical paths from a redacted sample. This one
 * takes a plain value and is for looking at a result — a job's output, a tool
 * run, a node test. Both exist because they answer different questions, and
 * collapsing them would mean either sending every job output through the
 * summariser or teaching the picker to walk raw values.
 *
 * The thing it replaces is `<pre>{JSON.stringify(value, null, 2)}</pre>`, which
 * is fine for a flat object and useless for the nested results the AI, Kaggle
 * and FFmpeg nodes actually return.
 */

type Kind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

const KIND_ICONS: Record<Kind, typeof Braces> = {
  object: Braces,
  array: Brackets,
  string: Type,
  number: Hash,
  boolean: ToggleLeft,
  null: CircleSlash,
};

/**
 * The repo's file-reference convention, as returned by every artifact-producing
 * tool: `{ type: 'file', artifactId, filename, mimeType, size }`.
 *
 * Recognised structurally rather than by field name alone, so an ordinary
 * object that happens to have an `artifactId` is not mistaken for one.
 */
export interface FileReference {
  artifactId: string;
  filename?: string;
  mimeType?: string;
  size?: number;
}

function asFileReference(value: unknown): FileReference | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = record['artifactId'];
  if (typeof id !== 'string' || id === '') return null;
  return {
    artifactId: id,
    ...(typeof record['filename'] === 'string' ? { filename: record['filename'] } : {}),
    ...(typeof record['mimeType'] === 'string' ? { mimeType: record['mimeType'] } : {}),
    ...(typeof record['size'] === 'number' ? { size: record['size'] } : {}),
  };
}

function kindOf(value: unknown): Kind {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'object':
      return 'object';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      return 'string';
  }
}

/** One line's worth of a value, for a collapsed row. */
function preview(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? '' : 's'}`;
  if (typeof value === 'object') {
    const keys = Object.keys(value as object);
    return keys.length === 0 ? '{}' : keys.slice(0, 4).join(', ') + (keys.length > 4 ? ' …' : '');
  }
  if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 120)}…` : value;
  return String(value);
}

export function JsonViewer({
  value,
  className,
  emptyLabel = 'Nothing was returned.',
}: {
  value: unknown;
  className?: string;
  emptyLabel?: string;
}) {
  const [raw, setRaw] = useState(false);
  const text = useMemo(() => safeStringify(value), [value]);

  const empty =
    value === null ||
    value === undefined ||
    (typeof value === 'object' && Object.keys(value as object).length === 0);

  return (
    <div className={clsx('flex min-h-0 flex-col', className)}>
      <div className="flex items-center gap-1.5 pb-1.5">
        <div className="flex rounded-2xl border border-line-bright/50" role="tablist">
          {(['tree', 'raw'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={raw === (mode === 'raw')}
              onClick={() => setRaw(mode === 'raw')}
              className={clsx(
                'px-2 py-0.5 text-[10px] uppercase tracking-wider',
                raw === (mode === 'raw') ? 'bg-panel-raised text-text' : 'text-text-faint',
              )}
            >
              {mode}
            </button>
          ))}
        </div>
        <CopyButton text={text} className="ml-auto" />
      </div>

      <div className="min-h-0 flex-1 overflow-auto rounded-2xl border border-line-bright/50 bg-ink/40">
        {empty ? (
          <p className="p-2 text-xs text-text-faint">{emptyLabel}</p>
        ) : raw ? (
          <pre className="p-2 font-code text-[11px] leading-relaxed text-text-dim">{text}</pre>
        ) : (
          <ul className="p-1 font-code text-[11px] leading-relaxed">
            <Row label="" value={value} depth={0} root />
          </ul>
        )}
      </div>
    </div>
  );
}

function Row({
  label,
  value,
  depth,
  root = false,
}: {
  label: string;
  value: unknown;
  depth: number;
  root?: boolean;
}) {
  // Open two levels deep by default: the thing worth reading is usually just
  // inside, and a viewer that shows one collapsed line is not a viewer.
  const [open, setOpen] = useState(depth < 2);
  const kind = kindOf(value);
  const branch = kind === 'object' || kind === 'array';
  const file = asFileReference(value);
  const Icon = file ? FileDown : KIND_ICONS[kind];

  const entries: Array<[string, unknown]> = branch
    ? Array.isArray(value)
      ? value.map((item, index) => [String(index), item])
      : Object.entries(value as Record<string, unknown>)
    : [];

  // The root object contributes its children without a wrapper row of its own.
  if (root && branch) {
    return (
      <>
        {entries.map(([key, child]) => (
          <Row key={key} label={key} value={child} depth={0} />
        ))}
      </>
    );
  }

  return (
    <li>
      <div
        className="group flex items-center gap-1 rounded-2xl px-1 py-0.5 hover:bg-panel-raised/70"
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
      >
        {branch && entries.length > 0 ? (
          <button
            type="button"
            onClick={() => setOpen((current) => !current)}
            aria-label={open ? `Collapse ${label}` : `Expand ${label}`}
            aria-expanded={open}
            className="grid size-6 shrink-0 place-items-center rounded-full shrink-0 text-text-faint hover:text-text"
          >
            <ChevronRight size={11} className={clsx('transition-transform', open && 'rotate-90')} />
          </button>
        ) : (
          <span className="w-[16px] shrink-0" aria-hidden />
        )}

        <Icon
          size={11}
          strokeWidth={1.75}
          aria-hidden
          className={clsx('shrink-0', file ? 'text-signal' : 'text-text-faint')}
        />
        <span className="shrink-0 text-text">{label}</span>
        <span className="min-w-0 flex-1 truncate text-text-faint">
          {file ? (file.filename ?? file.artifactId) : preview(value)}
        </span>
        {file ? <FileActions file={file} /> : null}
      </div>

      {branch && open && entries.length > 0 ? (
        <ul>
          {entries.map(([key, child]) => (
            <Row key={key} label={key} value={child} depth={depth + 1} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * Preview / Open / Download / Copy reference for a stored artifact.
 *
 * Every one of these goes through `GET /artifacts/:id/content`, which is the
 * only way bytes leave object storage — the browser never learns a bucket name
 * or a storage key (ADR 0009).
 */
function FileActions({ file }: { file: FileReference }) {
  const previewable =
    file.mimeType?.startsWith('image/') ||
    file.mimeType?.startsWith('video/') ||
    file.mimeType?.startsWith('audio/');
  const [open, setOpen] = useState(false);

  return (
    <span className="flex shrink-0 items-center gap-1 font-sans">
      {previewable ? (
        <IconLink onClick={() => setOpen((value) => !value)} label="Preview">
          {open ? 'Hide' : 'Preview'}
        </IconLink>
      ) : null}
      <a
        href={api.artifacts.contentUrl(file.artifactId)}
        target="_blank"
        rel="noreferrer"
        title="Open in a new tab"
        className="grid size-7 shrink-0 place-items-center rounded-full border border-line-bright/50 text-[10px] text-text-dim hover:border-line-bright hover:text-text"
      >
        <ExternalLink size={10} strokeWidth={1.75} aria-hidden />
      </a>
      <a
        href={api.artifacts.contentUrl(file.artifactId, true)}
        title="Download"
        className="grid size-7 shrink-0 place-items-center rounded-full border border-line-bright/50 text-[10px] text-text-dim hover:border-line-bright hover:text-text"
      >
        <Download size={10} strokeWidth={1.75} aria-hidden />
      </a>
      <CopyButton text={file.artifactId} label="Copy reference" compact />
      {open && previewable ? <Preview file={file} onClose={() => setOpen(false)} /> : null}
    </span>
  );
}

function Preview({ file, onClose }: { file: FileReference; onClose: () => void }) {
  const src = api.artifacts.contentUrl(file.artifactId);
  const kind = file.mimeType?.split('/')[0];
  return (
    <span className="group absolute right-4 z-10 mt-1 block rounded-lg border border-line-bright/50 bg-panel p-1 shadow-lg">
      <button
        type="button"
        onClick={onClose}
        aria-label="Close preview"
        className="absolute right-1.5 top-1.5 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-ink/70 text-text opacity-0 transition-opacity hover:bg-ink group-hover:opacity-100"
      >
        <X size={12} strokeWidth={2} />
      </button>
      {kind === 'image' ? (
        <img src={src} alt={file.filename ?? 'Preview'} className="max-h-64 max-w-sm rounded-lg" />
      ) : kind === 'video' ? (
        <video src={src} controls className="max-h-64 max-w-sm rounded-lg" />
      ) : (
        <AudioPlayer src={src} compact className="w-72" />
      )}
    </span>
  );
}

function IconLink({
  onClick,
  label,
  children,
}: {
  onClick: () => void;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      className="rounded-xl border border-line-bright/50 px-1 py-0.5 text-[10px] text-text-dim hover:border-line-bright hover:text-text"
    >
      {children}
    </button>
  );
}

export function CopyButton({
  text,
  label = 'Copy',
  className,
  compact = false,
}: {
  text: string;
  label?: string;
  className?: string;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      title={label}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className={clsx(
        'flex items-center gap-1 rounded-xl border border-line-bright/50 px-1.5 py-0.5 font-sans text-[10px] text-text-dim hover:border-line-bright hover:text-text',
        className,
      )}
    >
      {copied ? (
        <Check size={10} strokeWidth={1.75} aria-hidden />
      ) : (
        <Copy size={10} strokeWidth={1.75} aria-hidden />
      )}
      {compact ? null : copied ? 'Copied' : label}
    </button>
  );
}

/** JSON.stringify, but a circular or unserialisable value shows rather than throws. */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}
