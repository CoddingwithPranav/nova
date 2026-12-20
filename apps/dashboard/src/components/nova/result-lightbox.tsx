'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import type { ArtifactListItem, JobDto } from '@homelab/shared';
import { api } from '@/lib/api';
import { Modal } from '../ui/modal';
import { FilePreview } from '../files/file-preview';

/**
 * What Nova just made, at a size worth looking at.
 *
 * A generated picture used to be a 56-pixel thumbnail that opened a raw browser
 * tab, and a generated *video* had no preview at all — it fell through to a
 * filename chip. Seeing the thing is most of the reason to watch a run, so it
 * opens here instead: over the surface, steppable, with the download that was
 * the only thing the old link really offered.
 *
 * `Modal` is a native `<dialog>` and renders in the browser's top layer, which
 * is what lets it paint above Nova's own `z-50` portal without either of them
 * knowing about the other.
 */

export function ResultLightbox({
  job,
  onClose,
}: {
  job: JobDto | undefined;
  onClose: () => void;
}) {
  const artifacts = job?.artifacts ?? [];
  const [index, setIndex] = useState(0);

  // A different job means starting at its first file, not at the position the
  // last one happened to be left on.
  useEffect(() => setIndex(0), [job?.id]);

  const current = artifacts[Math.min(index, artifacts.length - 1)];

  const detail = useQuery({
    // The list entry on a job carries no `kept`/`expiresAt`, and `FilePreview`
    // wants the full row — the same id→detail pattern the asset field uses.
    queryKey: ['artifacts', 'detail', current?.id],
    queryFn: () => api.artifacts.get(current!.id),
    enabled: Boolean(current?.id),
  });

  const step = (by: number) => {
    setIndex((at) => Math.max(0, Math.min(artifacts.length - 1, at + by)));
  };

  useEffect(() => {
    if (artifacts.length < 2) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') step(-1);
      if (event.key === 'ArrowRight') step(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [artifacts.length]);

  if (!current) return null;

  return (
    <Modal
      open
      onClose={onClose}
      size="full"
      title={current.filename}
      subtitle={
        <span className="tabular text-xs text-text-faint">
          {job?.toolId}
          {artifacts.length > 1 ? ` · ${index + 1} of ${artifacts.length}` : ''}
        </span>
      }
      footer={
        <div className="flex items-center gap-1.5">
          {artifacts.length > 1 ? (
            <>
              <StepButton onClick={() => step(-1)} disabled={index === 0} label="Previous file">
                <ChevronLeft size={14} aria-hidden />
              </StepButton>
              <StepButton
                onClick={() => step(1)}
                disabled={index === artifacts.length - 1}
                label="Next file"
              >
                <ChevronRight size={14} aria-hidden />
              </StepButton>
            </>
          ) : null}
          <a
            href={api.artifacts.contentUrl(current.id, true)}
            className="ml-auto flex items-center gap-1.5 rounded-lg border border-line-bright/50 px-2 py-1 text-xs text-text-dim hover:border-line-bright hover:text-text"
          >
            <Download size={12} aria-hidden />
            Download
          </a>
        </div>
      }
    >
      {detail.data ? (
        <FilePreview
          artifact={detail.data as ArtifactListItem}
          onDownload={() => window.open(api.artifacts.contentUrl(current.id, true), '_blank')}
        />
      ) : detail.isError ? (
        <p className="px-4 py-8 text-center text-sm text-state-failed">
          This file is no longer here. An unfinished run&apos;s files are binned after a day
          unless they were kept.
        </p>
      ) : (
        <p className="px-4 py-8 text-center text-sm text-text-faint">Opening…</p>
      )}
    </Modal>
  );
}

function StepButton({
  onClick,
  disabled,
  label,
  children,
}: {
  onClick: () => void;
  disabled: boolean;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="rounded-xl border border-line-bright/50 p-1 text-text-dim hover:border-line-bright hover:text-text disabled:opacity-40 disabled:hover:border-line"
    >
      {children}
      <span className="sr-only">{label}</span>
    </button>
  );
}
