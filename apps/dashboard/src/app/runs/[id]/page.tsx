'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArrowLeft, Ban, Bookmark, ExternalLink, RotateCcw, Trash2, X } from 'lucide-react';
import { DAILY_LIMIT_CODE, EMPTY_GRAPH, isTerminalRunStatus, type NodeRunDto } from '@homelab/shared';
import { countdown, useNow } from '@/lib/countdown';
import { api } from '@/lib/api';
import { WorkflowCanvas } from '@/components/flow/workflow-canvas';
import { useGraphHistory } from '@/components/flow/use-graph-history';
import { NODE_STATE_STYLES } from '@/components/flow/node-styles';
import { RUN_STATE_STYLES } from '@/components/run-status';
import { formatDuration, formatRelativeTime } from '@/lib/format';
import { CopyButton, JsonViewer } from '@/components/ui/json-viewer';
import { ResizeHandle } from '@/components/ui/resize-handle';
import { useConfirm } from '@/components/ui/confirm';
import { useResizablePanel } from '@/components/ui/use-resizable-panel';

/**
 * One run, shown on the graph that produced it.
 *
 * The canvas is the same component the editor uses, in read-only mode with the
 * node states layered on — so debugging happens on the picture you built,
 * rather than on a list that has to be mentally mapped back onto it.
 */
export default function RunDetailPage() {
  const { id } = useParams<{ id: string }>();
  const queryClient = useQueryClient();
  const router = useRouter();
  const confirm = useConfirm();
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  const run = useQuery({
    queryKey: ['run', id],
    queryFn: () => api.runs.get(id),
    // Poll while it is moving; the SSE stream also invalidates this key, and
    // the interval is the backstop for a dropped connection.
    refetchInterval: (query) =>
      query.state.data && isTerminalRunStatus(query.state.data.status) ? false : 1500,
  });

  const tools = useQuery({ queryKey: ['tools'], queryFn: api.tools.list });
  const history = useGraphHistory(EMPTY_GRAPH);
  const { reset } = history;

  const graph = run.data?.graph;
  const runId = run.data?.id;

  // Seeded once per run, in an effect rather than during render. The ref is
  // what makes "once" true: the run is refetched every second-and-a-half while
  // it moves, and each response is a fresh object, so a dependency on the graph
  // alone would re-seed the canvas on every poll.
  const seededRunId = useRef<string | null>(null);
  useEffect(() => {
    if (!graph || !runId || seededRunId.current === runId) return;
    seededRunId.current = runId;
    reset(graph);
  }, [runId, graph, reset]);

  const cancel = useMutation({
    mutationFn: () => api.runs.cancel(id),
    onSuccess: (updated) => queryClient.setQueryData(['run', id], updated),
  });

  // Only what failed, from what already exists: a two-minute music track that
  // finished beside a failed clip is kept, and only the clip and what waited
  // on it run again (docs/adr/0022).
  const retryFailed = useMutation({
    mutationFn: () => api.runs.retryFailed(id),
    onSuccess: (updated) => queryClient.setQueryData(['run', id], updated),
  });

  // An unfinished run's files sit in the Bin for a day; this takes them out.
  const keepFiles = useMutation({
    mutationFn: () => api.runs.keepFiles(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['artifacts'] }),
  });

  // Deleting a run keeps its files: they are detached, never deleted
  // (`job-deletion.ts`). Only a finished run can go — cancel one first.
  const remove = useMutation({
    mutationFn: async () => {
      const result = await api.runs.removeMany([id]);
      if (!result.deleted) throw new Error(result.results[0]?.error ?? 'Not deleted');
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['runs'] });
      router.push('/runs');
    },
  });

  /**
   * The panel that explains one node's run, docked under the table the same
   * way the editor's node test panel is docked under the canvas — a fixed
   * strip you resize once, rather than JSON sitting inline in the page flow
   * where seeing it meant scrolling past however many rows the run had.
   */
  const panel = useResizablePanel({
    storageKey: 'run-node-detail',
    direction: 'vertical',
    edge: 'start',
    defaultSize: 280,
    minSize: 160,
    maxSize: () => Math.max(220, Math.round(window.innerHeight * 0.7)),
  });

  if (run.isPending) return <p className="eyebrow pulse p-6">Loading run</p>;
  if (!run.data)
    return <p className="p-6 text-sm text-state-failed">This run no longer exists.</p>;

  const data = run.data;
  const retryableCount =
    data?.nodeRuns?.filter(
      (nodeRun) =>
        nodeRun.status === 'FAILED' ||
        nodeRun.status === 'CANCELLED' ||
        (nodeRun.status === 'SKIPPED' && nodeRun.error?.startsWith('An earlier node failed')),
    ).length ?? 0;
  const style = RUN_STATE_STYLES[data.status];
  const nodeRuns = data.nodeRuns ?? [];
  const selected = nodeRuns.find((node) => node.nodeId === selectedNodeId) ?? null;

  return (
    <div className="panel flex min-h-0 flex-1 flex-col overflow-y-auto">
      <header className="flex flex-wrap items-center gap-3 border-b border-line-bright/30 px-4 py-2.5">
        <Link
          href="/runs"
          aria-label="Back to runs"
          className="text-text-faint transition-colors hover:text-text"
        >
          <ArrowLeft size={16} strokeWidth={1.75} />
        </Link>

        <div className="min-w-0 flex-1">
          <Link
            href={`/automation/${data.workflowId}`}
            className="font-display truncate text-sm font-medium text-text hover:text-signal"
          >
            {data.workflowName}
          </Link>
          <div className="eyebrow mt-0.5">
            v{data.workflowVersion} · {data.trigger.toLowerCase()} ·{' '}
            {formatRelativeTime(data.createdAt)}
          </div>
        </div>

        <div className="flex items-center gap-3">
          <span className={clsx('flex items-center gap-2 text-xs', style.text)}>
            <span
              aria-hidden
              className={clsx(
                'size-2 rounded-full',
                style.dot,
                data.status === 'RUNNING' && 'pulse',
              )}
            />
            {style.label}
          </span>

          {!isTerminalRunStatus(data.status) ? (
            <button
              type="button"
              onClick={() => cancel.mutate()}
              disabled={cancel.isPending}
              className="flex items-center gap-1.5 rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text-dim transition-colors hover:border-state-failed hover:text-state-failed disabled:opacity-40"
            >
              <Ban size={13} strokeWidth={1.75} />
              {cancel.isPending ? 'Cancelling…' : 'Cancel'}
            </button>
          ) : null}

          {/* A running run can hold failed nodes while other branches wait — the retry leaves those alone. */}
          {(data.status === 'FAILED' || data.status === 'CANCELLED' || data.status === 'RUNNING') && retryableCount > 0 ? (
            <button
              type="button"
              onClick={() => retryFailed.mutate()}
              disabled={retryFailed.isPending}
              title="Re-runs only the failed nodes and the ones skipped because of them. Completed nodes keep their outputs."
              className="flex items-center gap-1.5 rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text-dim transition-colors hover:border-signal hover:text-text disabled:opacity-40"
            >
              <RotateCcw size={13} strokeWidth={1.75} />
              {retryFailed.isPending
                ? 'Retrying…'
                : `Retry ${retryableCount} failed node${retryableCount === 1 ? '' : 's'}`}
            </button>
          ) : null}
          {retryFailed.error ? (
            <span className="text-[11px] text-state-failed">{(retryFailed.error as Error).message}</span>
          ) : null}

          {data.status === 'FAILED' || data.status === 'CANCELLED' ? (
            <button
              type="button"
              onClick={() => keepFiles.mutate()}
              disabled={keepFiles.isPending || keepFiles.isSuccess}
              title={
                data.finishedAt
                  ? `This run's files are in the Bin until ${new Date(new Date(data.finishedAt).getTime() + 24 * 3_600_000).toLocaleString()}. Keep takes them out.`
                  : "This run's files are in the Bin for a day. Keep takes them out."
              }
              className="flex items-center gap-1.5 rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text-dim transition-colors hover:border-signal hover:text-text disabled:opacity-40"
            >
              <Bookmark size={13} strokeWidth={1.75} />
              {keepFiles.isPending ? 'Keeping…' : keepFiles.isSuccess ? `Kept ${keepFiles.data.updated} file${keepFiles.data.updated === 1 ? '' : 's'}` : 'Keep files'}
            </button>
          ) : null}

          {isTerminalRunStatus(data.status) ? (
            <button
              type="button"
              onClick={async () => {
                const ok = await confirm({
                  title: 'Delete this run?',
                  body: 'It leaves run history for good. Files it made are kept — they stay in Files.',
                  confirmLabel: 'Delete run',
                  danger: true,
                });
                if (ok) remove.mutate();
              }}
              disabled={remove.isPending}
              className="flex items-center gap-1.5 rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text-dim transition-colors hover:border-state-failed hover:text-state-failed disabled:opacity-40"
            >
              <Trash2 size={13} strokeWidth={1.75} />
              {remove.isPending ? 'Deleting…' : 'Delete'}
            </button>
          ) : null}
          {remove.error ? (
            <span className="text-[11px] text-state-failed">{(remove.error as Error).message}</span>
          ) : null}
        </div>
      </header>

      {data.error ? (
        <p className="border-b border-state-failed/30 bg-state-failed/5 px-4 py-2 text-[11px] text-state-failed">
          {data.error}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-6 border-b border-line bg-panel px-4 py-2">
        <Stat label="Queue wait" value={data.queueWaitMs} />
        <Stat label="Duration" value={data.durationMs} />
        <Stat
          label="Nodes"
          text={`${nodeRuns.filter((n) => n.status === 'COMPLETED').length}/${nodeRuns.length} completed`}
        />
      </div>

      <div className="h-[46vh] max-h-[520px] min-h-[300px] shrink-0">
        <WorkflowCanvas
          history={history}
          tools={tools.data ?? []}
          problems={[]}
          nodeRuns={nodeRuns}
          readOnly
          onNodeSelect={(nodeId) => setSelectedNodeId(nodeId)}
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col border-t border-line">
        <div className="min-h-0 flex-1 overflow-y-auto">
          <NodeRunTable
            nodeRuns={nodeRuns}
            selectedNodeId={selectedNodeId}
            onSelect={(nodeId) => setSelectedNodeId(nodeId === selectedNodeId ? null : nodeId)}
          />
        </div>

        {selected ? (
          <>
            <ResizeHandle panel={panel} direction="vertical" />
            <section
              ref={panel.panelRef as React.RefCallback<HTMLElement>}
              style={{ height: `var(--panel-size, 280px)` }}
              className="flex shrink-0 flex-col overflow-hidden bg-panel"
              aria-label="Node run detail"
            >
              <header className="flex items-center gap-2 border-b border-line px-3 py-1.5">
                <span className="eyebrow">Node</span>
                <span className="truncate text-xs text-text">{selected.nodeId}</span>
                <span className="truncate text-xs text-text-faint">
                  {selected.toolId}
                </span>
                <span
                  className={clsx(
                    'ml-2 flex items-center gap-1.5 text-xs',
                    NODE_STATE_STYLES[selected.status].text,
                  )}
                >
                  <span
                    aria-hidden
                    className={clsx(
                      'size-2 rounded-full',
                      NODE_STATE_STYLES[selected.status].dot,
                      selected.status === 'RUNNING' && 'pulse',
                    )}
                  />
                  {NODE_STATE_STYLES[selected.status].label}
                </span>

                <div className="ml-auto flex items-center gap-1.5">
                  {/* Everything about this node's run in one paste — the node
                      id, tool, status, error and the full input/output —
                      rather than four separate copies to hand over when
                      reporting a bug. */}
                  <CopyButton
                    text={debugBundle(selected)}
                    label="Copy for debugging"
                    compact
                  />
                  {selected.jobId ? (
                    <Link
                      href={`/jobs/${selected.jobId}`}
                      className="flex items-center gap-1 rounded-lg border border-line-bright/50 px-2 py-1 text-[11px] text-text-dim hover:border-line-bright hover:text-text"
                    >
                      <ExternalLink size={11} strokeWidth={1.75} aria-hidden />
                      Job
                    </Link>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setSelectedNodeId(null)}
                    aria-label="Close node detail"
                    className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-text"
                  >
                    <X size={13} strokeWidth={1.75} aria-hidden />
                  </button>
                </div>
              </header>

              <div className="min-h-0 flex-1 overflow-auto p-2">
                {selected.error ? (
                  <div className="mb-2 flex items-start gap-1.5 px-2">
                    <p className="min-w-0 flex-1 text-xs text-state-failed">{selected.error}</p>
                    <CopyButton text={selected.error} compact className="shrink-0" />
                  </div>
                ) : null}
                <NodeRunDetail nodeRun={selected} />
              </div>
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
}

/** One node run's whole story, as one paste — meant for reporting a bug. */
function debugBundle(nodeRun: NodeRunDto): string {
  return JSON.stringify(
    {
      nodeId: nodeRun.nodeId,
      toolId: nodeRun.toolId,
      status: nodeRun.status,
      attempts: nodeRun.attempts,
      error: nodeRun.error ?? null,
      input: nodeRun.input ?? null,
      output: nodeRun.output ?? null,
    },
    null,
    2,
  );
}

function Stat({ label, value, text }: { label: string; value?: number | null; text?: string }) {
  return (
    <div>
      <div className="eyebrow">{label}</div>
      <div className="tabular mt-0.5 text-sm text-text">
        {text ?? (value == null ? '—' : formatDuration(value))}
      </div>
    </div>
  );
}

function NodeRunTable({
  nodeRuns,
  selectedNodeId,
  onSelect,
}: {
  nodeRuns: NodeRunDto[];
  selectedNodeId: string | null;
  onSelect: (nodeId: string) => void;
}) {
  const now = useNow();
  if (nodeRuns.length === 0) {
    return <p className="px-4 py-6 text-sm text-text-faint">No nodes ran.</p>;
  }

  return (
    <div>
      <table className="w-full table-fixed text-sm lg:table-auto">
        <thead>
          <tr className="border-b border-line text-left">
            <th className="eyebrow px-4 py-2 font-normal">Node</th>
            <th className="eyebrow hidden px-4 py-2 font-normal md:table-cell">Tool</th>
            <th className="eyebrow w-28 px-4 py-2 font-normal">Status</th>
            <th className="eyebrow hidden px-4 py-2 text-right font-normal lg:table-cell">Attempts</th>
            <th className="eyebrow hidden px-4 py-2 text-right font-normal sm:table-cell">Duration</th>
            <th className="eyebrow hidden px-4 py-2 font-normal md:table-cell">Detail</th>
          </tr>
        </thead>
        <tbody>
          {nodeRuns.map((nodeRun) => {
            const style = NODE_STATE_STYLES[nodeRun.status];
            const active = nodeRun.nodeId === selectedNodeId;

            return (
              <tr
                key={nodeRun.id}
                onClick={() => onSelect(nodeRun.nodeId)}
                className={clsx(
                  'cursor-pointer border-b border-line/60 transition-colors last:border-0',
                  active ? 'bg-panel-raised' : 'hover:bg-panel-raised/70',
                )}
              >
                <td className="truncate px-4 py-2 text-xs text-text" title={nodeRun.nodeId}>{nodeRun.nodeId}</td>
                <td className="hidden truncate px-4 py-2 text-xs text-text-dim md:table-cell">{nodeRun.toolId}</td>
                <td className="px-4 py-2">
                  <span className={clsx('flex items-center gap-2 text-xs', style.text)}>
                    <span
                      aria-hidden
                      className={clsx(
                        'size-2 rounded-full',
                        style.dot,
                        nodeRun.status === 'RUNNING' && 'pulse',
                      )}
                    />
                    {style.label}
                  </span>
                </td>
                <td className="tabular hidden px-4 py-2 text-right text-xs text-text-dim lg:table-cell">
                  {nodeRun.attempts}
                </td>
                <td className="tabular hidden px-4 py-2 text-right text-xs text-text-dim sm:table-cell">
                  {nodeRun.durationMs == null ? '—' : formatDuration(nodeRun.durationMs)}
                </td>
                <td className="hidden px-4 py-2 text-xs text-text-faint md:table-cell">
                  {nodeRun.status === 'SKIPPED' && nodeRun.errorCode === DAILY_LIMIT_CODE ? (
                    <span className="line-clamp-1 text-state-cancelled" title={nodeRun.error ?? undefined}>
                      {nodeRun.error}
                    </span>
                  ) : nodeRun.error ? (
                    <span className="line-clamp-1 text-state-failed">{nodeRun.error}</span>
                  ) : nodeRun.status === 'QUEUED' && (nodeRun.scheduledFor || nodeRun.blockedReason) ? (
                    <span className="line-clamp-1 text-state-waiting" title={nodeRun.blockedReason ?? undefined}>
                      {nodeRun.scheduledFor && !nodeRun.blockedReason?.startsWith('Waiting:')
                        ? `posts ${countdown(nodeRun.scheduledFor, now)} — `
                        : ''}
                      {nodeRun.blockedReason?.replace(/\s*\(.*\)$/, '') ?? 'held'}
                    </span>
                  ) : nodeRun.jobId ? (
                    <Link
                      href={`/jobs/${nodeRun.jobId}`}
                      onClick={(event) => event.stopPropagation()}
                      className="hover:text-signal"
                    >
                      view job
                    </Link>
                  ) : (
                    '—'
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function NodeRunDetail({ nodeRun }: { nodeRun: NodeRunDto }) {
  return (
    <div className="grid gap-4 border-t border-line px-4 py-3 lg:grid-cols-2">
      <JsonPanel title="Input" value={nodeRun.input} />
      <JsonPanel title="Output" value={nodeRun.output} />
    </div>
  );
}

function JsonPanel({ title, value }: { title: string; value: unknown }) {
  return (
    <section>
      <h3 className="eyebrow mb-1.5">{title}</h3>
      <JsonViewer value={value} className="max-h-72" emptyLabel="—" />
    </section>
  );
}
