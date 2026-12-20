'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, FolderOpen, X } from 'lucide-react';
import { previewKindFor, type ArtifactKind } from '@homelab/shared';
import { api } from '@/lib/api';
import { formatBytes } from '@/lib/format';
import { AssetPicker } from './asset-picker';
import { FileGlyph } from '../files/file-icon';

/**
 * The `file` control: a chosen file, and a button that opens the asset picker.
 *
 * Clicking here never opens the browser's own file dialog. It opens the
 * library first, because the common case is a file the lab already holds — a
 * frame a previous run produced, or something uploaded last week. Uploading is
 * one button *inside* that library, so choosing and uploading are the same
 * flow rather than two.
 *
 * The stored value is `{ type: 'file', artifactId, … }` — the same shape every
 * tool's file output already carries, so a field filled here and a field bound
 * to an upstream node hold the same thing and the tool cannot tell them apart.
 */
export function AssetField({
  value,
  onChange,
  acceptedKinds,
  disabled,
}: {
  value: unknown;
  onChange: (value: unknown) => void;
  acceptedKinds?: ArtifactKind[];
  disabled?: boolean;
}) {
  const [picking, setPicking] = useState(false);
  const artifactId = idOf(value);

  // Resolved rather than trusted to the stored copy: the filename may have been
  // changed, or the file deleted, since this node was configured.
  const { data, isLoading, isError } = useQuery({
    queryKey: ['artifacts', 'detail', artifactId],
    queryFn: () => api.artifacts.get(artifactId as string),
    enabled: Boolean(artifactId),
    retry: false,
    staleTime: 30_000,
  });

  return (
    <>
      {artifactId ? (
        <div className="mt-1.5 flex items-center gap-2 rounded-2xl border border-line-bright/50 bg-ink p-2">
          <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-2xl bg-panel-raised">
            {data && previewKindFor(data.mimeType, data.filename) === 'image' ? (
              // A plain <img>, for the same reason FilePreview uses one: the
              // bytes come from an authenticated route next/image cannot fetch.
              <img
                src={api.artifacts.contentUrl(data.id)}
                alt=""
                className="size-full object-cover"
              />
            ) : data ? (
              <FileGlyph
                filename={data.filename}
                mimeType={data.mimeType}
                kind={data.kind}
                size={16}
              />
            ) : null}
          </div>

          <div className="min-w-0 flex-1">
            {isLoading ? (
              <p className="text-[11px] text-text-faint">Loading…</p>
            ) : isError || !data ? (
              <p className="flex items-center gap-1.5 text-[11px] text-state-failed">
                <AlertTriangle size={12} strokeWidth={1.75} className="shrink-0" />
                This file no longer exists — choose another.
              </p>
            ) : (
              <>
                <div className="truncate text-xs text-text" title={data.filename}>
                  {data.filename}
                </div>
                <div className="tabular mt-0.5 text-[10px] text-text-faint">
                  {data.kind.toLowerCase()} · {formatBytes(data.bytes)}
                </div>
              </>
            )}
          </div>

          <button
            type="button"
            disabled={disabled}
            onClick={() => setPicking(true)}
            className="shrink-0 rounded-xl border border-line-bright/50 px-2 py-1 text-[11px] text-text-dim transition-colors hover:border-signal hover:text-signal disabled:opacity-40"
          >
            Change
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-label="Clear file"
            onClick={() => onChange(undefined)}
            className="grid size-7 shrink-0 place-items-center rounded-full shrink-0 text-text-faint transition-colors hover:bg-panel-raised/70 hover:text-text disabled:opacity-40"
          >
            <X size={13} strokeWidth={1.75} />
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={() => setPicking(true)}
          className="mt-1.5 flex w-full items-center justify-center gap-2 rounded-full border border-dashed border-line bg-ink px-3 py-3 text-[11px] text-text-dim transition-colors hover:border-signal hover:text-signal disabled:opacity-40"
        >
          <FolderOpen size={13} strokeWidth={1.75} />
          Choose or upload a file
        </button>
      )}

      <AssetPicker
        open={picking}
        onClose={() => setPicking(false)}
        {...(acceptedKinds ? { acceptedKinds } : {})}
        onSelect={(artifact) =>
          onChange({
            type: 'file',
            artifactId: artifact.id,
            filename: artifact.filename,
            mimeType: artifact.mimeType,
            size: artifact.bytes,
            previewable: previewKindFor(artifact.mimeType, artifact.filename) !== 'none',
          })
        }
      />
    </>
  );
}

/** The same three shapes `artifactIdOf` accepts in the tool SDK. */
function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value;
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const id = record['artifactId'] ?? record['id'];
  return typeof id === 'string' && id.trim() !== '' ? id : null;
}
