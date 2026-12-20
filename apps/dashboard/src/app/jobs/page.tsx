'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Eye, RotateCw, Trash2, X } from 'lucide-react';
import { isTerminalStatus, progressStateFor, type ArtifactDto, type JobDto, type JobStats, type JobStatus } from '@homelab/shared';
import { api, type PurgeJobsFilter } from '@/lib/api';
import { Segmented } from '@/components/ui/segmented';
import { useRowSelection, useSelectionKeys } from '@/lib/use-row-selection';
import { formatRelativeTime, jobElapsed } from '@/lib/format';
import { PageHeader } from '@/components/page-header';
import { ToolTile } from '@/components/flow/icon';
import { accentFor } from '@/components/flow/node-styles';
import { BulkBar, SelectAllBox } from '@/components/bulk-bar';
import { PurgeDialog } from '@/components/purge-dialog';
import { useConfirm } from '@/components/ui/confirm';
import { useToast } from '@/components/ui/toast';
import { ProgressBar, STATE_STYLES, StatusBadge } from '@/components/status';
import { Modal } from '@/components/ui/modal';
import { JsonViewer } from '@/components/ui/json-viewer';
import { Skeleton } from '@/components/ui/skeleton';

const FILTERS: Array<{ value: JobStatus | 'ALL'; label: string }> = [
  { value: 'ALL', label: 'All' },
  { value: 'RUNNING', label: 'Running' },
  { value: 'QUEUED', label: 'Queued' },
  { value: 'COMPLETED', label: 'Completed' },
  { value: 'FAILED', label: 'Failed' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

const PAGE_SIZE = 50;

/** How far back Clear history reaches; 0 is every finished job. */
const PURGE_AGES = [
  { id: '1', label: '1 day' },
  { id: '7', label: '7 days' },
  { id: '30', label: '30 days' },
  { id: '90', label: '90 days' },
  { id: '0', label: 'Any age' },
] as const;

/**
 * The list's columns, one template for the header and every row: select,
 * job, state, elapsed, created, result, action. Every track has a fixed width
 * except the job's, which is `minmax(0, 1fr)` — so a long name or a long
 * waiting note truncates inside its own column and can never widen the row.
 * The table this replaced sized columns to their content, and one unbroken
 * "waiting for the upstream…" line made every row scroll sideways.
 */
const COLUMNS = clsx(
  'grid items-center gap-x-3',
  'grid-cols-[1.25rem_minmax(0,1fr)_2.25rem]',
  'sm:grid-cols-[1.25rem_minmax(0,1fr)_7rem_4.5rem_6.5rem]',
  'lg:grid-cols-[1.25rem_minmax(0,1fr)_7rem_4.5rem_4.5rem_6.5rem]',
  'xl:grid-cols-[1.25rem_minmax(0,1fr)_7rem_4.5rem_4.5rem_2rem_6.5rem]',
);

/** A job that is still in the lab's hands — the only ones worth a progress bar. */
const LIVE = new Set<JobStatus>(['QUEUED', 'RESERVED', 'RUNNING', 'WAITING']);

/**
 * The queue.
 *
 * Full-bleed rather than inside the app's page scroll: the header and filters
 * stay put and the rows scroll under them, so a lab that has run ten thousand
 * jobs is still navigable. Pages are fetched as you reach the bottom — the
 * cursor the API has always returned was never being used, so the page simply
 * stopped at fifty jobs with no indication there were more.
 */
export default function JobsPage() {
  const [filter, setFilter] = useState<JobStatus | 'ALL'>('ALL');
  const toolList = useQuery({ queryKey: ['tools'], queryFn: api.tools.list, staleTime: 60_000 });
  // The same counts the Overview charts read, so each filter says what it holds.
  const stats = useQuery({ queryKey: ['jobs', 'stats'], queryFn: api.jobs.stats, refetchInterval: 15_000 });
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [purgeDays, setPurgeDays] = useState(7);
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();

  const jobs = useInfiniteQuery({
    queryKey: ['jobs', filter],
    queryFn: ({ pageParam }) =>
      api.jobs.list({
        ...(filter === 'ALL' ? {} : { status: filter }),
        take: PAGE_SIZE,
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  const rows = jobs.data?.pages.flatMap((page) => page.jobs) ?? [];
  const selection = useRowSelection(rows);

  // What the purge deletes, described the same way the API filters it. The
  // status filter carries through only when it is a terminal one — a purge
  // aimed at RUNNING is refused by the schema, and offering it here would put
  // that refusal in front of the operator after they had already confirmed.
  const purgeFilter = useMemo<PurgeJobsFilter>(
    () => ({
      ...(filter !== 'ALL' && isTerminalStatus(filter) ? { status: filter } : {}),
      ...(purgeDays > 0 ? { olderThanDays: purgeDays } : {}),
    }),
    [filter, purgeDays],
  );

  const cancel = useMutation({
    mutationFn: api.jobs.cancel,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['jobs'] }),
  });

  const retry = useMutation({
    mutationFn: api.jobs.retry,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['jobs'] }),
  });

  const removeMany = useMutation({
    mutationFn: api.jobs.removeMany,
    onSuccess: (result) => {
      selection.clear();
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      if (result.failed > 0) {
        // Naming the reason matters: the only way a job refuses to delete is
        // that it is still running, and the fix is to cancel it.
        const reasons = [...new Set(result.results.filter((r) => !r.deleted).map((r) => r.error))];
        toast.error(`${result.deleted} deleted, ${result.failed} kept — ${reasons.join('; ')}`);
      } else {
        toast.success(`Deleted ${result.deleted} job${result.deleted === 1 ? '' : 's'}`);
      }
    },
    onError: (cause: unknown) =>
      toast.error(cause instanceof Error ? cause.message : 'Could not delete those jobs.'),
  });

  const deleteSelected = useCallback(async () => {
    const ids = selection.ids;
    if (ids.length === 0) return;
    const live = rows.filter((job) => ids.includes(job.id) && !isTerminalStatus(job.status));

    const confirmed = await confirm({
      title: `Delete ${ids.length} job${ids.length === 1 ? '' : 's'}?`,
      danger: true,
      confirmLabel: `Delete ${ids.length}`,
      body: (
        <div className="space-y-2">
          <p>
            Their log lines go too. The files they produced are kept — they move to the Files
            page, where you can delete them separately.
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

  // Load the next page when the sentinel at the end of the list comes into
  // view. An IntersectionObserver rather than a scroll handler, so nothing
  // runs per frame while you drag the scrollbar.
  const sentinel = useRef<HTMLDivElement | null>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = jobs;
  useEffect(() => {
    const target = sentinel.current;
    if (!target || !hasNextPage) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !isFetchingNextPage) void fetchNextPage();
      },
      { rootMargin: '200px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, rows.length]);

  // Each row shows its tool by name and mark; the registry is already cached by every page that lists tools.
  const toolsById = new Map((toolList.data ?? []).map((tool) => [tool.id, tool]));

  return (
    <div className="flex min-h-0 flex-1 flex-col p-4 sm:p-6">
      <PageHeader eyebrow="Queue" title="Jobs" />

      <div className="mb-4 flex items-center gap-2">
        <Segmented
          label="Filter jobs by state"
          value={filter}
          onChange={setFilter}
          // The bar scrolls inside itself; letting it shrink is what keeps
          // Clear history on screen on a phone.
          className="min-w-0 shrink!"
          segments={FILTERS.map((option) => ({
            id: option.value,
            label: option.label,
            count: countFor(stats.data, option.value),
            alert: option.value === 'FAILED',
          }))}
        />
        <button
          type="button"
          onClick={() => setPurgeOpen(true)}
          title="Clear history"
          className="ml-auto flex h-10 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium text-text-dim transition-colors hover:bg-state-failed/12 hover:text-state-failed focus-visible:outline-2 focus-visible:outline-signal sm:px-3.5"
        >
          <Trash2 size={15} aria-hidden />
          <span className="max-sm:sr-only">Clear history</span>
        </button>
      </div>

      {selection.count > 0 ? (
        <div className="mb-3">
          <BulkBar
            count={selection.count}
            noun="job"
            onClear={selection.clear}
            onDelete={() => void deleteSelected()}
            pending={removeMany.isPending}
          />
        </div>
      ) : null}

      {/* min-h-0 is load-bearing: without it a flex child refuses to shrink
          below its content and the overflow moves to the whole page. */}
      <div role="table" aria-label="Jobs" className="panel flex min-h-0 flex-1 flex-col overflow-hidden">
        <div role="rowgroup" className="shrink-0 border-b border-line-bright/25">
          <div role="row" className={clsx(COLUMNS, 'h-11 px-4 text-xs font-medium text-text-faint')}>
            <span role="columnheader" className="flex">
              <SelectAllBox
                allSelected={selection.allSelected}
                someSelected={selection.count > 0}
                onToggle={selection.toggleAll}
                label="Select all jobs"
              />
            </span>
            <span role="columnheader">Job</span>
            <span role="columnheader" className="max-sm:sr-only">State</span>
            <span role="columnheader" className="hidden text-right lg:block">Took</span>
            <span role="columnheader" className="hidden text-right sm:block">Created</span>
            <span role="columnheader" className="hidden xl:block">
              <span className="sr-only">Result</span>
            </span>
            <span role="columnheader">
              <span className="sr-only">Action</span>
            </span>
          </div>
        </div>

        <div role="rowgroup" aria-busy={jobs.isPending} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
          {jobs.isPending ? (
            <JobRowsLoading />
          ) : rows.length === 0 ? (
            <div role="row" className="px-4 py-16 text-center text-sm text-text-dim">
              <span role="cell">
                No {filter === 'ALL' ? '' : STATE_STYLES[filter].label.toLowerCase()} jobs.{' '}
                <Link href="/tools" className="text-signal hover:underline">
                  Start one from Tools
                </Link>
              </span>
            </div>
          ) : (
            rows.map((job) => {
              const tool = toolsById.get(job.toolId);
              const name = tool?.node.label || tool?.name || job.toolId;
              const selected = selection.isSelected(job.id);
              const live = LIVE.has(job.status);
              return (
                <div
                  key={job.id}
                  role="row"
                  aria-selected={selected}
                  className={clsx(
                    COLUMNS,
                    'group/row relative min-h-16 border-b border-line-bright/15 px-4 py-2.5 transition-colors duration-150 last:border-b-0 hover:bg-panel-raised/45',
                    selected && 'bg-signal/7 hover:bg-signal/10',
                  )}
                >
                  <span role="cell" className="flex">
                    <input
                      type="checkbox"
                      checked={selected}
                      aria-label={`Select ${name} ${job.id.slice(-8)}`}
                      onChange={() => undefined}
                      onClick={(event) => selection.toggle(job.id, event.shiftKey)}
                      className="size-4 cursor-pointer accent-signal"
                    />
                  </span>

                  {/* The job by its tool's name and mark; the second line is
                      whatever the operator most needs about it right now. */}
                  <span role="cell" className="min-w-0">
                    <Link href={`/jobs/${job.id}`} className="group/link flex min-w-0 items-center gap-3 rounded-xl focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-signal">
                      <ToolTile brand={tool?.node.brand} icon={tool?.node.icon ?? 'Box'} accent={accentFor(tool?.category ?? '')} size={34} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold text-text transition-colors group-hover/link:text-signal">
                          {name}
                        </span>
                        <JobDetail job={job} named={name !== job.toolId} />
                      </span>
                    </Link>
                    {live && job.status === 'RUNNING' ? (
                      <ProgressBar job={{ ...job, blockedReason: null }} className="mt-1.5 pl-[46px]" />
                    ) : null}
                  </span>

                  <span role="cell" className="max-sm:sr-only">
                    <StatusBadge status={job.status} />
                  </span>
                  <span role="cell" className="tabular hidden text-right text-xs text-text-dim lg:block">
                    {job.startedAt ? jobElapsed(job.startedAt, job.finishedAt) : <span className="text-text-faint">—</span>}
                  </span>
                  <span role="cell" className="tabular hidden text-right text-xs text-text-faint sm:block">
                    <time dateTime={job.createdAt} title={new Date(job.createdAt).toLocaleString()}>
                      {formatRelativeTime(job.createdAt)}
                    </time>
                  </span>
                  <span role="cell" className="hidden justify-center xl:flex">
                    <ResultPreview output={job.output} toolId={job.toolId} artifacts={job.artifacts} />
                  </span>
                  <span role="cell" className="flex justify-end">
                    {live ? (
                      <RowAction label="Cancel" icon={<X size={15} aria-hidden />} danger disabled={cancel.isPending} onClick={() => cancel.mutate(job.id)} />
                    ) : (
                      <RowAction label="Run again" icon={<RotateCw size={14} aria-hidden />} disabled={retry.isPending} onClick={() => retry.mutate(job.id)} />
                    )}
                  </span>
                </div>
              );
            })
          )}
          {hasNextPage ? (
            <div ref={sentinel} className="px-4 py-4 text-center text-xs text-text-faint">
              {isFetchingNextPage ? 'Loading more…' : ''}
            </div>
          ) : null}
        </div>

        <footer className="tabular flex shrink-0 items-center gap-2 border-t border-line-bright/25 px-4 py-2.5 text-xs text-text-faint">
          <span>
            {rows.length} job{rows.length === 1 ? '' : 's'}
            {hasNextPage ? ' loaded' : ''}
          </span>
          {selection.count > 0 ? <span className="text-signal">· {selection.count} selected</span> : null}
        </footer>
      </div>

      <PurgeDialog
        open={purgeOpen}
        onClose={() => setPurgeOpen(false)}
        title="Purge jobs"
        noun="job"
        filter={purgeFilter}
        describeFilter={`${
          filter !== 'ALL' && isTerminalStatus(filter) ? STATE_STYLES[filter].label.toLowerCase() : 'finished'
        } jobs${purgeDays > 0 ? ` older than ${purgeDays} day${purgeDays === 1 ? '' : 's'}` : ', whatever their age'}`}
        preview={api.jobs.purgePreview}
        purge={api.jobs.purge}
        onDone={(result) => {
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });
          toast.success(
            `Purged ${result.deleted} job${result.deleted === 1 ? '' : 's'}${
              result.hasMore ? ' — more still match, run it again' : ''
            }`,
          );
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-text-faint">Finished more than</span>
          <Segmented
            label="How old"
            size="sm"
            value={String(purgeDays) as (typeof PURGE_AGES)[number]['id']}
            onChange={(id) => setPurgeDays(Number(id))}
            segments={PURGE_AGES}
          />
        </div>
      </PurgeDialog>
    </div>
  );
}

/** Each filter's count: a job waiting for a slot or a review is queued as far as the operator is concerned. */
function countFor(stats: JobStats | undefined, filter: JobStatus | 'ALL'): number | undefined {
  if (!stats) return undefined;
  if (filter === 'ALL') return Object.values(stats).reduce((sum, value) => sum + value, 0);
  return stats[filter as keyof JobStats];
}

/**
 * The line under a job's name: why it is waiting, why it failed, or — when
 * nothing needs saying — which tool and which job. On a phone, where the State
 * column is gone, it leads with the state.
 */
function JobDetail({ job, named }: { job: JobDto; named: boolean }) {
  const style = STATE_STYLES[job.status];
  const { caption, retrying } = progressStateFor(job);
  const note =
    job.status === 'FAILED' || job.status === 'CANCELLED'
      ? job.error
      : job.status === 'RUNNING'
        ? null
        : caption || null;
  const tone =
    job.status === 'FAILED' ? 'text-state-failed/85' : retrying || job.blockedReason ? 'text-state-cancelled' : 'text-text-faint';

  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-text-faint">
      <span className={clsx('flex shrink-0 items-center gap-1.5 sm:hidden', style.text)}>
        <span aria-hidden className={clsx('size-1.5 rounded-full', style.dot)} />
        {style.label}
        <span aria-hidden className="text-text-faint">·</span>
      </span>
      {note ? (
        <span className={clsx('min-w-0 truncate', tone)} title={note}>
          {note}
        </span>
      ) : (
        <span className="tabular min-w-0 truncate">
          {named ? `${job.toolId} · ` : ''}
          {job.id.slice(-8)}
          <span className="sm:hidden"> · {formatRelativeTime(job.createdAt)}</span>
        </span>
      )}
    </span>
  );
}

/** Cancel or Run again: a labelled pill from a tablet up, its icon alone on a phone. */
function RowAction({
  label,
  icon,
  danger = false,
  disabled,
  onClick,
}: {
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      className={clsx(
        'flex h-9 items-center justify-center gap-1.5 rounded-full text-xs font-medium whitespace-nowrap text-text-dim transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-signal disabled:opacity-40 max-sm:w-9 sm:px-3',
        danger ? 'hover:bg-state-failed/12 hover:text-state-failed' : 'hover:bg-panel-raised/70 hover:text-signal',
      )}
    >
      {icon}
      <span className="max-sm:sr-only">{label}</span>
    </button>
  );
}

/** Rows shaped like jobs — tile, name, line, state — while the first page loads. */
function JobRowsLoading() {
  return (
    <>
      {['w-40', 'w-56', 'w-32', 'w-48', 'w-36', 'w-44', 'w-28', 'w-52'].map((width, index) => (
        <div key={index} aria-hidden className={clsx(COLUMNS, 'min-h-16 border-b border-line-bright/15 px-4 py-2.5')}>
          <Skeleton className="size-4 rounded" />
          <div className="flex min-w-0 items-center gap-3">
            <Skeleton className="size-[34px] shrink-0 rounded-xl" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className={clsx('h-3.5 max-w-full rounded-md', width)} />
              <Skeleton className="h-2.5 w-24 rounded-md" />
            </div>
          </div>
          <Skeleton className="h-7 w-24 rounded-full max-sm:hidden" />
          <Skeleton className="ml-auto hidden h-3 w-10 rounded-md lg:block" />
          <Skeleton className="ml-auto hidden h-3 w-12 rounded-md sm:block" />
          <span className="hidden xl:block" />
          <Skeleton className="ml-auto h-7 w-9 rounded-full sm:w-20" />
        </div>
      ))}
    </>
  );
}

/** An eye icon that opens a modal with the full job output and media previews. */
function ResultPreview({
  output,
  toolId,
  artifacts,
}: {
  output: unknown;
  toolId: string;
  artifacts?: ArtifactDto[];
}) {
  const [open, setOpen] = useState(false);
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(new Set());

  const mediaArtifacts = (artifacts ?? []).filter(
    (a) => a.mimeType.startsWith('image/') || a.mimeType.startsWith('video/'),
  );

  const hasOutput = output !== null && output !== undefined;
  const hasMedia = mediaArtifacts.length > 0;

  // Nothing to open: an empty cell, not a column of dashes.
  if (!hasOutput && !hasMedia) return null;

  const visibleMedia = mediaArtifacts.filter((a) => !hiddenIds.has(a.id));

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setHiddenIds(new Set());
          setOpen(true);
        }}
        aria-label="View result"
        className="text-text-faint transition-colors hover:text-signal"
      >
        <Eye size={14} strokeWidth={1.75} />
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Job Result"
        subtitle={toolId}
        size="lg"
      >
        {visibleMedia.length > 0 ? (
          <div className="border-b border-line px-4 py-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {visibleMedia.map((artifact) => {
                const src = api.artifacts.contentUrl(artifact.id);
                const isImage = artifact.mimeType.startsWith('image/');
                return (
                  <div key={artifact.id} className="group relative">
                    <button
                      type="button"
                      onClick={() =>
                        setHiddenIds((prev) => new Set([...prev, artifact.id]))
                      }
                      aria-label={`Close ${artifact.filename}`}
                      className="grid size-6 shrink-0 place-items-center rounded-full absolute right-1.5 top-1.5 z-10 bg-ink/70 text-text opacity-0 transition-opacity hover:bg-ink group-hover:opacity-100"
                    >
                      <X size={12} strokeWidth={2} />
                    </button>
                    {isImage ? (
                      <img
                        src={src}
                        alt={artifact.filename}
                        className="w-full rounded-2xl border border-line-bright/50 object-cover"
                      />
                    ) : (
                      <video
                        src={src}
                        controls
                        className="w-full rounded-2xl border border-line-bright/50"
                      />
                    )}
                    <div className="mt-1 truncate text-[10px] text-text-faint">
                      {artifact.filename}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
        {hasOutput ? (
          <JsonViewer value={output} className="max-h-[60vh] px-4 py-3" />
        ) : (
          <p className="px-4 py-6 text-center text-sm text-text-faint">No output data.</p>
        )}
      </Modal>
    </>
  );
}
