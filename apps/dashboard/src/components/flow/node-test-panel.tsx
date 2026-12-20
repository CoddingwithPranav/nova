'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleX, ExternalLink, RotateCcw, TriangleAlert, X } from 'lucide-react';
import Link from 'next/link';
import { isTerminalStatus, type UnresolvedBinding } from '@homelab/shared';
import { api } from '@/lib/api';
import { ProgressBar, StatusBadge } from '@/components/status';
import { JsonViewer } from '@/components/ui/json-viewer';
import { ResizeHandle } from '../ui/resize-handle';
import { useResizablePanel } from '../ui/use-resizable-panel';

/**
 * What one node produced, without leaving the canvas.
 *
 * Testing a node used to navigate to a run page, which meant losing the graph
 * you were building in order to look at one node's JSON. It is an ordinary
 * job, so everything here — status, progress, cancel, retry, artifacts — is
 * the same machinery the Jobs page uses (ADR 0017).
 */
export function NodeTestPanel({
  jobId,
  nodeLabel,
  unresolved,
  onClose,
  onRetest,
}: {
  jobId: string;
  nodeLabel: string;
  unresolved: readonly UnresolvedBinding[];
  onClose: () => void;
  onRetest: () => void;
}) {
  const queryClient = useQueryClient();
  const panel = useResizablePanel({
    storageKey: 'dock',
    direction: 'vertical',
    edge: 'start',
    defaultSize: 300,
    minSize: 140,
    maxSize: () => Math.max(200, Math.round(window.innerHeight * 0.7)),
  });

  const job = useQuery({
    queryKey: ['job', jobId],
    queryFn: () => api.jobs.get(jobId),
    // SSE already patches status and progress into this key; the poll is the
    // backstop that fills in output and artifacts, which the stream does not
    // carry. It stops as soon as the job is terminal.
    refetchInterval: (query) =>
      query.state.data && isTerminalStatus(query.state.data.status) ? false : 1000,
  });

  const cancel = useMutation({
    mutationFn: () => api.jobs.cancel(jobId),
    onSuccess: (updated) => queryClient.setQueryData(['job', jobId], updated),
  });

  const data = job.data;

  return (
    <>
      <ResizeHandle panel={panel} direction="vertical" />
      <section
        ref={panel.panelRef as React.RefCallback<HTMLElement>}
        style={{ height: `var(--panel-size, 300px)` }}
        className="flex shrink-0 flex-col border-t border-line bg-panel"
        aria-label="Node test result"
      >
        <header className="flex items-center gap-2 border-b border-line px-3 py-1.5">
          <span className="eyebrow">Test</span>
          <span className="truncate font-display text-xs text-text">{nodeLabel}</span>
          {data ? <StatusBadge status={data.status} /> : null}

          <div className="ml-auto flex items-center gap-1.5">
            {data && !isTerminalStatus(data.status) ? (
              <Action onClick={() => cancel.mutate()} disabled={cancel.isPending}>
                <CircleX size={11} strokeWidth={1.75} aria-hidden />
                Cancel
              </Action>
            ) : (
              <Action onClick={onRetest}>
                <RotateCcw size={11} strokeWidth={1.75} aria-hidden />
                Test again
              </Action>
            )}
            <Link
              href={`/jobs/${jobId}`}
              className="flex items-center gap-1 rounded-lg border border-line-bright/50 px-2 py-1 text-[11px] text-text-dim hover:border-line-bright hover:text-text"
            >
              <ExternalLink size={11} strokeWidth={1.75} aria-hidden />
              Job
            </Link>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close test panel"
              className="rounded p-1 text-text-faint hover:text-text"
            >
              <X size={13} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
        </header>

        {data ? <ProgressBar job={data} className="border-b border-line px-3 py-1.5" /> : null}

        {unresolved.length > 0 ? (
          <div className="flex items-start gap-1.5 border-b border-line bg-state-cancelled/5 px-3 py-1.5 text-[11px] text-state-cancelled">
            <TriangleAlert size={11} strokeWidth={1.75} className="mt-0.5 shrink-0" aria-hidden />
            <span>
              Ran without{' '}
              {unresolved.map((binding) => binding.field).join(', ')} — the upstream node has no
              recorded output yet. Nothing was invented for it; run that node once and test again.
            </span>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-auto p-2">
          {job.isPending ? (
            <p className="text-xs text-text-faint">Submitting…</p>
          ) : data?.status === 'FAILED' ? (
            <div className="space-y-1.5">
              <p className="text-xs text-state-failed">{data.error}</p>
              {data.remediation ? (
                <p className="text-[11px] text-text-dim">{data.remediation}</p>
              ) : null}
              {data.errorCode ? (
                <p className="text-[10px] text-text-faint">{data.errorCode}</p>
              ) : null}
            </div>
          ) : data?.output !== null && data?.output !== undefined ? (
            <JsonViewer value={data.output} className="h-full" />
          ) : (
            <p className="text-xs text-text-faint">
              {data && isTerminalStatus(data.status)
                ? 'This node returned nothing.'
                : 'Waiting for output…'}
            </p>
          )}
        </div>
      </section>
    </>
  );
}

function Action({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex items-center gap-1 rounded-xl border border-line-bright/50 px-2 py-1 text-[11px] text-text-dim hover:border-line-bright hover:text-text disabled:opacity-50"
    >
      {children}
    </button>
  );
}
