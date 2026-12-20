'use client';

import { useState } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { Download, Play } from 'lucide-react';
import { previewKindFor, type ArtifactListItem } from '@homelab/shared';
import { api } from '@/lib/api';
import { formatBytes, formatRelativeTime } from '@/lib/format';
import { FileGlyph, KIND_ACCENT } from './file-icon';

interface ViewProps {
  artifacts: ArtifactListItem[];
  selected: ReadonlySet<string>;
  onToggleSelect: (id: string, event: React.MouseEvent | React.KeyboardEvent) => void;
  onOpen: (artifact: ArtifactListItem) => void;
  onDownload: (artifact: ArtifactListItem) => void;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
}

/**
 * Keyboard handling shared by both views.
 *
 * Roving tabindex rather than a tab stop per file: a page of sixty artifacts
 * should be one stop on the way to the rest of the page, not sixty.
 */
function rowKeyHandler({
  artifacts,
  index,
  onOpen,
  onToggleSelect,
  onActiveIndexChange,
  columns,
}: {
  artifacts: ArtifactListItem[];
  index: number;
  onOpen: ViewProps['onOpen'];
  onToggleSelect: ViewProps['onToggleSelect'];
  onActiveIndexChange: (index: number) => void;
  columns: number;
}) {
  return (event: React.KeyboardEvent<HTMLElement>) => {
    const move = (next: number) => {
      event.preventDefault();
      const clamped = Math.max(0, Math.min(next, artifacts.length - 1));
      onActiveIndexChange(clamped);
      const target = event.currentTarget.parentElement?.children[clamped];
      (target?.querySelector('[data-file-cell]') as HTMLElement | null)?.focus();
    };

    switch (event.key) {
      case 'ArrowRight':
        return move(index + 1);
      case 'ArrowLeft':
        return move(index - 1);
      case 'ArrowDown':
        return move(index + columns);
      case 'ArrowUp':
        return move(index - columns);
      case 'Home':
        return move(0);
      case 'End':
        return move(artifacts.length - 1);
      case 'Enter':
        event.preventDefault();
        return onOpen(artifacts[index]!);
      case ' ':
        event.preventDefault();
        return onToggleSelect(artifacts[index]!.id, event);
      default:
        return undefined;
    }
  };
}

// ─── Grid ────────────────────────────────────────────────────────────────────

export function FileGrid(props: ViewProps) {
  const { artifacts, selected, onToggleSelect, onOpen, onDownload, activeIndex } = props;

  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {artifacts.map((artifact, index) => (
        <FileCard
          key={artifact.id}
          artifact={artifact}
          isSelected={selected.has(artifact.id)}
          isActive={activeIndex === index}
          onToggleSelect={onToggleSelect}
          onOpen={onOpen}
          onDownload={onDownload}
          onKeyDown={keyHandlerFor(props, index, 3)}
        />
      ))}
    </ul>
  );
}

/** A plain factory, not a hook — it builds a handler and calls nothing. */
function keyHandlerFor(props: ViewProps, index: number, columns: number) {
  return rowKeyHandler({
    artifacts: props.artifacts,
    index,
    onOpen: props.onOpen,
    onToggleSelect: props.onToggleSelect,
    onActiveIndexChange: props.onActiveIndexChange,
    columns,
  });
}

function FileCard({
  artifact,
  isSelected,
  isActive,
  onToggleSelect,
  onOpen,
  onDownload,
  onKeyDown,
}: {
  artifact: ArtifactListItem;
  isSelected: boolean;
  isActive: boolean;
  onToggleSelect: ViewProps['onToggleSelect'];
  onOpen: ViewProps['onOpen'];
  onDownload: ViewProps['onDownload'];
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
}) {
  const previewKind = previewKindFor(artifact.mimeType, artifact.filename);
  const isImage = previewKind === 'image';
  const isVideo = previewKind === 'video';
  // The poster is made by the API on first request; until it exists — or if
  // it never can be — the glyph stands in, by the image failing to load.
  const [posterFailed, setPosterFailed] = useState(false);
  const final = finalOf(artifact);
  const inspiration = inspirationOf(artifact);

  return (
    <li
      className={clsx(
        'panel group relative overflow-hidden transition-[border-color,transform] duration-150 hover:-translate-y-0.5 hover:border-signal/45',
        isSelected && 'border-signal shadow-[0_0_0_1px_var(--color-signal)]',
      )}
    >
      <label className="absolute top-2.5 left-2.5 z-10 flex cursor-pointer items-center rounded-full bg-ink/70 p-1.5 transition-opacity">
        <span className="sr-only">Select {artifact.filename}</span>
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => undefined}
          onClick={(event) => {
            event.stopPropagation();
            onToggleSelect(artifact.id, event);
          }}
          className={clsx(
            'size-4 cursor-pointer accent-signal transition-opacity',
            isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus:opacity-100 pointer-coarse:opacity-100',
          )}
        />
      </label>

      <button
        type="button"
        data-file-cell
        tabIndex={isActive ? 0 : -1}
        onClick={() => onOpen(artifact)}
        onKeyDown={onKeyDown}
        aria-label={`Open ${artifact.filename}`}
        className="block w-full cursor-pointer"
      >
        {isImage ? (
          // A plain <img>: the bytes come from the authenticated API route,
          // which next/image cannot fetch with credentials.
          <img
            src={api.artifacts.contentUrl(artifact.id)}
            alt=""
            loading="lazy"
            decoding="async"
            className="h-40 w-full bg-ink/60 object-contain"
          />
        ) : isVideo && !posterFailed ? (
          <span className="relative block">
            <img
              src={api.artifacts.posterUrl(artifact.id)}
              alt=""
              loading="lazy"
              decoding="async"
              onError={() => setPosterFailed(true)}
              className="h-40 w-full bg-ink/60 object-contain"
            />
            <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <span className="rounded-full bg-ink/70 p-2 text-text">
                <Play size={16} strokeWidth={1.75} fill="currentColor" />
              </span>
            </span>
          </span>
        ) : (
          <div className="flex h-40 flex-col items-center justify-center gap-2 bg-ink/60">
            <FileGlyph
              filename={artifact.filename}
              mimeType={artifact.mimeType}
              kind={artifact.kind}
              size={28}
            />
            <span className={clsx('text-xs font-semibold capitalize', KIND_ACCENT[artifact.kind])}>{artifact.kind.toLowerCase()}</span>
          </div>
        )}
      </button>

      <div className="border-t border-line-bright/25 px-3.5 py-3">
        <p className="flex items-center gap-1.5 text-[13px] font-semibold text-text" title={artifact.filename}>
          <span className="truncate">{artifact.filename}</span>
          {final ? <FinalBadge final={final} /> : null}
          <BinBadge artifact={artifact} />
        </p>
        <div className="mt-1 flex items-center justify-between gap-2">
          {artifact.job ? (
            <Link href={`/jobs/${artifact.jobId}`} className="relative z-10 truncate text-xs text-text-faint hover:text-signal">
              {artifact.job.toolId}
            </Link>
          ) : inspiration ? (
            <span className="truncate text-xs text-text-faint">{inspiration.category ?? 'TikTok Ads inspiration'}</span>
          ) : (
            <span className="truncate text-xs text-text-faint">Uploaded</span>
          )}
          <div className="flex shrink-0 items-center gap-2">
            <span className="tabular text-xs text-text-faint">
              {formatBytes(artifact.bytes)} · {formatRelativeTime(artifact.createdAt)}
            </span>
            <button
              type="button"
              onClick={() => onDownload(artifact)}
              aria-label={`Download ${artifact.filename}`}
              className="grid size-6 shrink-0 place-items-center rounded-full text-text-faint transition-colors hover:text-signal"
            >
              <Download size={13} strokeWidth={1.75} />
            </button>
          </div>
        </div>
        {inspiration?.note ? (
          <p className="mt-1.5 line-clamp-2 text-[11px] text-text-dim" title={inspiration.note}>
            {inspiration.note}
          </p>
        ) : null}
      </div>
    </li>
  );
}

/** A captured TikTok Ads trending template — its grid category and the ready-made prompt text, not our own generated output. */
function inspirationOf(artifact: ArtifactListItem): { category: string | null; note: string | null } | null {
  if (artifact.metadata?.source !== 'tiktok-ads-inspiration') return null;
  const category = artifact.metadata.category;
  const note = artifact.metadata.note;
  return { category: typeof category === 'string' ? category : null, note: typeof note === 'string' ? note : null };
}

// ─── List ────────────────────────────────────────────────────────────────────

export function FileList(props: ViewProps) {
  const { artifacts, selected, onToggleSelect, onOpen, onDownload, activeIndex } = props;

  return (
    <ul className="panel divide-y divide-line-bright/20 overflow-hidden">
      {artifacts.map((artifact, index) => (
        <li
          key={artifact.id}
          className={clsx(
            'group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-panel-raised/50',
            selected.has(artifact.id) && 'bg-signal/6',
          )}
        >
          <label className="flex cursor-pointer items-center">
            <span className="sr-only">Select {artifact.filename}</span>
            <input
              type="checkbox"
              checked={selected.has(artifact.id)}
              onChange={() => undefined}
              onClick={(event) => onToggleSelect(artifact.id, event)}
              className="size-4 cursor-pointer accent-signal"
            />
          </label>

          <RowThumb artifact={artifact} />

          <button
            type="button"
            data-file-cell
            tabIndex={activeIndex === index ? 0 : -1}
            onClick={() => onOpen(artifact)}
            onKeyDown={keyHandlerFor(props, index, 1)}
            className="min-w-0 flex-1 cursor-pointer text-left"
          >
            <span className="flex items-center gap-1.5 text-[13px] font-semibold text-text">
              <span className="truncate">{artifact.filename}</span>
              {finalOf(artifact) ? <FinalBadge final={finalOf(artifact)!} /> : null}
              <BinBadge artifact={artifact} />
            </span>
            <span className="text-xs text-text-faint">
              {artifact.kind} · {artifact.job?.toolId ?? 'Uploaded'}
            </span>
          </button>

          <span className="tabular hidden w-20 shrink-0 text-right text-xs text-text-dim sm:block">
            {formatBytes(artifact.bytes)}
          </span>
          <span className="tabular hidden w-20 shrink-0 text-right text-xs text-text-faint sm:block">
            {formatRelativeTime(artifact.createdAt)}
          </span>

          <button
            type="button"
            onClick={() => onDownload(artifact)}
            aria-label={`Download ${artifact.filename}`}
            className="grid size-7 shrink-0 place-items-center rounded-full shrink-0 text-text-faint transition-colors hover:text-signal"
          >
            <Download size={14} strokeWidth={1.75} />
          </button>
        </li>
      ))}
    </ul>
  );
}

// ─── Finals ──────────────────────────────────────────────────────────────────

interface FinalOf {
  workflowRunId: string;
  workflowName: string | null;
}

/**
 * The run that handed this file to its review gate or publisher — set by the
 * orchestrator on `metadata.final`, which is what makes it a deliverable
 * rather than one of the pieces it was cut from.
 */
export function finalOf(artifact: ArtifactListItem): FinalOf | null {
  const metadata = artifact.metadata;
  if (!metadata || metadata['final'] !== true) return null;
  const of = (metadata['finalOf'] ?? {}) as Record<string, unknown>;
  return {
    workflowRunId: typeof of['workflowRunId'] === 'string' ? of['workflowRunId'] : '',
    workflowName: typeof of['workflowName'] === 'string' ? of['workflowName'] : null,
  };
}

function FinalBadge({ final }: { final: FinalOf }) {
  const badge = (
    <span
      className="shrink-0 rounded-full border border-signal/40 bg-signal/12 px-2 text-[10px] font-semibold text-signal"
      title={final.workflowName ? `Final output of ${final.workflowName}` : 'Final output'}
    >
      Final
    </span>
  );
  return final.workflowRunId ? (
    <Link href={`/runs/${final.workflowRunId}`} onClick={(event) => event.stopPropagation()}>
      {badge}
    </Link>
  ) : (
    badge
  );
}

/** A list row's glyph — or, for a picture or a clip, a small thumbnail of it. */
function RowThumb({ artifact }: { artifact: ArtifactListItem }) {
  const kind = previewKindFor(artifact.mimeType, artifact.filename);
  const [failed, setFailed] = useState(false);
  if (!failed && (kind === 'image' || kind === 'video')) {
    return (
      <img
        src={kind === 'image' ? api.artifacts.contentUrl(artifact.id) : api.artifacts.posterUrl(artifact.id)}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
        className="size-9 shrink-0 rounded-2xl bg-ink object-cover"
      />
    );
  }
  return (
    <span className="flex size-9 shrink-0 items-center justify-center">
      <FileGlyph filename={artifact.filename} mimeType={artifact.mimeType} kind={artifact.kind} size={15} />
    </span>
  );
}

/** "expires in 18 h" for a file the Bin will take, "kept" for one the operator saved. */
export function expiryLabel(expiresAt: string | null, now = Date.now()): string | null {
  if (!expiresAt) return null;
  const ms = new Date(expiresAt).getTime() - now;
  if (Number.isNaN(ms)) return null;
  if (ms <= 0) return 'expiring';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `expires in ${Math.max(1, minutes)} min`;
  const hours = Math.round(ms / 3_600_000);
  if (hours < 48) return `expires in ${hours} h`;
  return `expires in ${Math.round(hours / 24)} d`;
}

/**
 * The file's standing with retention: kept, or on the Bin's clock. Links to
 * the run whose failure or cancellation put it there.
 */
function BinBadge({ artifact }: { artifact: ArtifactListItem }) {
  const label = artifact.kept ? 'kept' : expiryLabel(artifact.expiresAt);
  if (!label) return null;
  const badge = (
    <span
      className={clsx(
        'shrink-0 rounded-full border px-2 text-[10px] font-semibold',
        artifact.kept ? 'border-line-bright/50 bg-panel text-text-dim' : 'border-state-failed/40 bg-state-failed/10 text-state-failed',
      )}
      title={
        artifact.kept
          ? 'Kept: retention leaves this file alone'
          : artifact.run
            ? `In the Bin — the run "${artifact.run.name}" ${artifact.run.status.toLowerCase()}. Deleted a day after it ended unless kept.`
            : 'In the Bin — a node test\'s output, deleted a day later unless kept.'
      }
    >
      {label}
    </span>
  );
  return artifact.run ? (
    <Link href={`/runs/${artifact.run.id}`} onClick={(event) => event.stopPropagation()}>
      {badge}
    </Link>
  ) : (
    badge
  );
}
