'use client';

import Link from 'next/link';
import { useCallback, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Trash2, Workflow } from 'lucide-react';
import {
  WORKFLOW_RUN_STATUSES,
  isTerminalRunStatus,
  type WorkflowRunStatus,
} from '@homelab/shared';
import { api, type PurgeRunsFilter } from '@/lib/api';
import { useRowSelection, useSelectionKeys } from '@/lib/use-row-selection';
import { PageHeader } from '@/components/page-header';
import { BulkBar, SelectAllBox } from '@/components/bulk-bar';
import { PurgeDialog } from '@/components/purge-dialog';
import { Segmented } from '@/components/ui/segmented';
import { useConfirm } from '@/components/ui/confirm';
import { useToast } from '@/components/ui/toast';
import { RUN_STATE_STYLES } from '@/components/run-status';
import { formatDuration, formatRelativeTime } from '@/lib/format';

export default function RunsPage() {
  const [status, setStatus] = useState<WorkflowRunStatus | 'ALL'>('ALL');
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [purgeDays, setPurgeDays] = useState(7);
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();

  const runs = useQuery({
    queryKey: ['runs', status],
    queryFn: () => api.runs.list(status === 'ALL' ? {} : { status }),
    refetchInterval: 5000,
  });

  const rows = useMemo(() => runs.data?.runs ?? [], [runs.data]);
  const selection = useRowSelection(rows);

  const removeMany = useMutation({
    mutationFn: api.runs.removeMany,
    onSuccess: (result) => {
      selection.clear();
      void queryClient.invalidateQueries({ queryKey: ['runs'] });
      // The jobs those runs spawned go with them, so the Jobs page is stale too.
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      if (result.failed > 0) {
        const reasons = [...new Set(result.results.filter((r) => !r.deleted).map((r) => r.error))];
        toast.error(`${result.deleted} deleted, ${result.failed} kept — ${reasons.join('; ')}`);
      } else {
        toast.success(`Deleted ${result.deleted} run${result.deleted === 1 ? '' : 's'}`);
      }
    },
    onError: (cause: unknown) =>
      toast.error(cause instanceof Error ? cause.message : 'Could not delete those runs.'),
  });

  const deleteSelected = useCallback(async () => {
    const ids = selection.ids;
    if (ids.length === 0) return;
    const live = rows.filter((run) => ids.includes(run.id) && !isTerminalRunStatus(run.status));

    const confirmed = await confirm({
      title: `Delete ${ids.length} run${ids.length === 1 ? '' : 's'}?`,
      danger: true,
      confirmLabel: `Delete ${ids.length}`,
      body: (
        <div className="space-y-2">
          <p>
            The node history and the jobs those nodes produced go too. The files they produced are
            kept — they move to the Files page, where you can delete them separately. The
            workflows themselves are untouched.
          </p>
          {live.length > 0 ? (
            <p className="text-state-cancelled">
              {live.length} of these {live.length === 1 ? 'is' : 'are'} still running and will be
              skipped. Cancel {live.length === 1 ? 'it' : 'them'} first.
            </p>
          ) : null}
        </div>
      ),
    });
    if (confirmed) removeMany.mutate(ids);
  }, [selection, rows, confirm, removeMany]);

  useSelectionKeys(selection.count, { onClear: selection.clear, onDelete: deleteSelected });

  const purgeFilter = useMemo<PurgeRunsFilter>(
    () => ({
      ...(status !== 'ALL' && isTerminalRunStatus(status) ? { status } : {}),
      ...(purgeDays > 0 ? { olderThanDays: purgeDays } : {}),
    }),
    [status, purgeDays],
  );

  return (
    <>
      <PageHeader eyebrow="History" title="Runs" />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Segmented
          label="Filter by status"
          value={status}
          onChange={setStatus}
          segments={[
            { id: 'ALL' as const, label: 'All' },
            ...WORKFLOW_RUN_STATUSES.map((value) => ({
              id: value,
              label: RUN_STATE_STYLES[value].label,
              icon: <span className={clsx('size-2 rounded-full', RUN_STATE_STYLES[value].dot)} aria-hidden />,
            })),
          ]}
        />

        {/* One control for clearing history: how old, then Purge. */}
        <div className="glass ml-auto flex h-10 items-center gap-2 rounded-full pr-1 pl-4 text-[13px] text-text-dim">
          <label className="flex items-center gap-2">
            Older than
            <input
              type="number"
              min={0}
              max={3650}
              value={purgeDays}
              onChange={(event) => setPurgeDays(Number(event.target.value))}
              aria-label="Purge runs older than this many days"
              className="tabular h-7 w-14 rounded-full border border-line-bright/50 bg-ink/60 text-center text-text focus:border-signal focus:outline-none"
            />
            days
          </label>
          <button
            type="button"
            onClick={() => setPurgeOpen(true)}
            className="flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold text-state-failed transition-colors hover:bg-state-failed/12"
          >
            <Trash2 size={14} aria-hidden />
            Purge
          </button>
        </div>
      </div>

      {selection.count > 0 ? (
        <div className="mb-3">
          <BulkBar
            count={selection.count}
            noun="run"
            onClear={selection.clear}
            onDelete={() => void deleteSelected()}
            pending={removeMany.isPending}
          />
        </div>
      ) : null}

      {runs.isPending ? (
        <p className="eyebrow pulse">Loading runs</p>
      ) : rows.length === 0 ? (
        <div className="panel flex flex-col items-center px-6 py-14 text-center">
          <span className="grid size-12 place-items-center rounded-[16px] border border-line-bright/50 bg-panel-raised/70 text-text-dim">
            <Workflow className="size-5" strokeWidth={1.75} />
          </span>
          <p className="mt-3 text-sm text-text-dim">
            {status === 'ALL' ? 'Nothing has run yet.' : `No ${status.toLowerCase()} runs.`}
          </p>
          <p className="mt-1 text-xs text-text-faint">
            Runs appear here the moment a workflow starts, and keep their inputs, outputs and
            timings afterwards.
          </p>
        </div>
      ) : (
        <div className="panel overflow-hidden">
          <table className="w-full table-fixed text-sm md:table-auto">
            <thead>
              <tr className="border-b border-line-bright/25 text-left">
                <th className="w-10 px-3 py-2 sm:px-4">
                  <SelectAllBox
                    allSelected={selection.allSelected}
                    someSelected={selection.count > 0}
                    onToggle={selection.toggleAll}
                    label="Select all runs"
                  />
                </th>
                <Th>Workflow</Th>
                <Th className="w-28 sm:w-32">Status</Th>
                <Th className="hidden md:table-cell">Trigger</Th>
                <Th className="hidden text-right lg:table-cell">Queue wait</Th>
                <Th className="hidden text-right md:table-cell">Duration</Th>
                <Th className="hidden w-24 text-right sm:table-cell">Started</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((run) => {
                const style = RUN_STATE_STYLES[run.status];
                return (
                  <tr
                    key={run.id}
                    className={clsx(
                      'border-b border-line-bright/20 transition-colors last:border-0 hover:bg-panel-raised/50',
                      selection.isSelected(run.id) && 'bg-signal/6',
                    )}
                  >
                    <td className="px-3 py-3.5 sm:px-4">
                      <input
                        type="checkbox"
                        checked={selection.isSelected(run.id)}
                        aria-label={`Select run of ${run.workflowName}`}
                        onChange={() => undefined}
                        onClick={(event) => selection.toggle(run.id, event.shiftKey)}
                        className="size-4 cursor-pointer accent-signal"
                      />
                    </td>
                    <td className="px-4 py-3.5">
                      <Link href={`/runs/${run.id}`} className="group block min-w-0">
                        <span className="block truncate font-semibold text-text transition-colors group-hover:text-signal">{run.workflowName}</span>
                        <span className="mt-0.5 block truncate text-xs text-text-faint">
                          v{run.workflowVersion}
                          <span className="sm:hidden"> · {formatRelativeTime(run.createdAt)}</span>
                        </span>
                      </Link>
                    </td>
                    <td className="px-4 py-3.5">
                      <span className={clsx('inline-flex h-7 items-center gap-1.5 rounded-full border border-current/25 bg-current/8 px-2.5 text-xs font-medium', style.text)}>
                        <span aria-hidden className={clsx('size-1.5 rounded-full', style.dot, run.status === 'RUNNING' && 'pulse')} />
                        {style.label}
                      </span>
                    </td>
                    <td className="hidden px-4 py-3.5 text-xs text-text-dim capitalize md:table-cell">
                      {run.trigger.toLowerCase()}
                    </td>
                    <td className="tabular hidden px-4 py-3.5 text-right text-xs text-text-dim lg:table-cell">
                      {run.queueWaitMs === null ? '—' : formatDuration(run.queueWaitMs)}
                    </td>
                    <td className="tabular hidden px-4 py-3.5 text-right text-xs text-text-dim md:table-cell">
                      {run.durationMs === null ? '—' : formatDuration(run.durationMs)}
                    </td>
                    <td className="hidden px-4 py-3.5 text-right text-xs text-text-faint sm:table-cell">
                      {formatRelativeTime(run.createdAt)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <PurgeDialog
        open={purgeOpen}
        onClose={() => setPurgeOpen(false)}
        title="Purge runs"
        noun="run"
        filter={purgeFilter}
        describeFilter={`${
          status !== 'ALL' && isTerminalRunStatus(status)
            ? RUN_STATE_STYLES[status].label.toLowerCase()
            : 'finished'
        } runs older than ${purgeDays} day${purgeDays === 1 ? '' : 's'}, and the jobs they produced`}
        preview={api.runs.purgePreview}
        purge={api.runs.purge}
        onDone={(result) => {
          void queryClient.invalidateQueries({ queryKey: ['runs'] });
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });
          toast.success(
            `Purged ${result.deleted} run${result.deleted === 1 ? '' : 's'}${
              result.hasMore ? ' — more still match, run it again' : ''
            }`,
          );
        }}
      />
    </>
  );
}

function Th({ children, className }: { children: React.ReactNode; className?: string }) {
  return <th className={clsx('px-4 py-3 text-xs font-medium text-text-faint', className)}>{children}</th>;
}


