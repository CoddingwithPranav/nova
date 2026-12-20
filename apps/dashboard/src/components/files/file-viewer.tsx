'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ChevronLeft, ChevronRight, Download, Pencil, Trash2 } from 'lucide-react';
import type { ArtifactListItem } from '@homelab/shared';
import { api } from '@/lib/api';
import { saveBlob } from '@/lib/download';
import { formatBytes, formatRelativeTime } from '@/lib/format';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm';
import { FilePreview } from './file-preview';
import { FileDetails } from './file-details';

/**
 * One file, opened.
 *
 * Preview and metadata share a dialog rather than living on a route of their
 * own: a file is something you glance at and go back from, and a modal keeps
 * the list — including its scroll position and selection — underneath.
 */
export function FileViewer({
  artifact,
  onClose,
  onStep,
  hasPrevious,
  hasNext,
}: {
  artifact: ArtifactListItem | null;
  onClose: () => void;
  onStep: (direction: -1 | 1) => void;
  hasPrevious: boolean;
  hasNext: boolean;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'preview' | 'details'>('preview');

  // A different file in the same dialog starts on the preview again.
  useEffect(() => setTab('preview'), [artifact?.id]);

  // Arrow keys step through the list without closing the dialog.
  useEffect(() => {
    if (!artifact) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.key === 'ArrowLeft' && hasPrevious) onStep(-1);
      if (event.key === 'ArrowRight' && hasNext) onStep(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [artifact, hasPrevious, hasNext, onStep]);

  const download = useMutation({
    mutationFn: async (target: ArtifactListItem) => {
      saveBlob(await api.artifacts.blob(target.id), target.filename);
    },
    onError: (cause: unknown) =>
      toast.error(cause instanceof Error ? cause.message : 'Could not download the file.'),
  });

  const rename = useMutation({
    mutationFn: ({ id, filename }: { id: string; filename: string }) =>
      api.artifacts.rename(id, filename),
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: ['artifacts'] });
      void queryClient.invalidateQueries({ queryKey: ['artifact', updated.id] });
      toast.success(`Renamed to ${updated.filename}.`);
    },
    onError: (cause: unknown) =>
      toast.error(cause instanceof Error ? cause.message : 'Could not rename the file.'),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.artifacts.remove(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['artifacts'] });
      toast.success('File deleted.');
      onClose();
    },
    onError: (cause: unknown) =>
      toast.error(cause instanceof Error ? cause.message : 'Could not delete the file.'),
  });

  if (!artifact) return null;

  const promptRename = () => {
    const next = window.prompt('New filename', artifact.filename);
    if (next === null) return;
    const trimmed = next.trim();
    if (trimmed === '' || trimmed === artifact.filename) return;
    rename.mutate({ id: artifact.id, filename: trimmed });
  };

  const promptDelete = async () => {
    const confirmed = await confirm({
      title: 'Delete this file?',
      danger: true,
      confirmLabel: 'Delete',
      body: (
        <>
          <span className="text-text">{artifact.filename}</span> and its{' '}
          {formatBytes(artifact.bytes)} on disk are removed for good. The job that produced it keeps
          its history.
        </>
      ),
    });
    if (confirmed) remove.mutate(artifact.id);
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="full"
      title={artifact.filename}
      subtitle={`${artifact.job?.toolId ?? 'Uploaded'} · ${formatBytes(artifact.bytes)} · ${formatRelativeTime(artifact.createdAt)}`}
      footer={
        <>
          <div className="mr-auto flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onStep(-1)}
              disabled={!hasPrevious}
              aria-label="Previous file"
              icon={<ChevronLeft size={13} strokeWidth={1.75} />}
            />
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onStep(1)}
              disabled={!hasNext}
              aria-label="Next file"
              icon={<ChevronRight size={13} strokeWidth={1.75} />}
            />
          </div>
          <Button
            size="sm"
            onClick={promptRename}
            disabled={rename.isPending}
            icon={<Pencil size={13} strokeWidth={1.75} />}
          >
            Rename
          </Button>
          <Button
            size="sm"
            variant="danger"
            onClick={() => void promptDelete()}
            disabled={remove.isPending}
            icon={<Trash2 size={13} strokeWidth={1.75} />}
          >
            Delete
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => download.mutate(artifact)}
            disabled={download.isPending}
            icon={<Download size={13} strokeWidth={1.75} />}
          >
            {download.isPending ? 'Preparing' : 'Download'}
          </Button>
        </>
      }
    >
      <div
        role="tablist"
        aria-label="File view"
        className="flex gap-1 border-b border-line px-3 py-2"
      >
        {(['preview', 'details'] as const).map((option) => (
          <button
            key={option}
            type="button"
            role="tab"
            aria-selected={tab === option}
            onClick={() => setTab(option)}
            className={clsx(
              'rounded-full px-3 py-1 text-[11px] capitalize transition-colors',
              tab === option
                ? 'bg-panel-raised text-text'
                : 'text-text-dim hover:bg-panel-raised/70 hover:text-text',
            )}
          >
            {option}
          </button>
        ))}
      </div>

      {tab === 'preview' ? (
        <FilePreview artifact={artifact} onDownload={() => download.mutate(artifact)} />
      ) : (
        <FileDetails artifact={artifact} />
      )}
    </Modal>
  );
}
