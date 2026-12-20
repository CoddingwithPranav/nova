'use client';

import Link from 'next/link';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ChevronDown, RotateCw, Search, Trash2, Workflow, X } from 'lucide-react';
import type { JobEventLevel, LogEntryDto } from '@homelab/shared';
import { api, type PurgeLogsFilter } from '@/lib/api';
import { useRowSelection, useSelectionKeys } from '@/lib/use-row-selection';
import { PageHeader } from '@/components/page-header';
import { BulkBar, SelectAllBox } from '@/components/bulk-bar';
import { PurgeDialog } from '@/components/purge-dialog';
import { Segmented } from '@/components/ui/segmented';
import { Skeleton } from '@/components/ui/skeleton';
import { useConfirm } from '@/components/ui/confirm';
import { useToast } from '@/components/ui/toast';

const LEVELS: Array<{ id: JobEventLevel | 'ALL'; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'DEBUG', label: 'Debug' },
  { id: 'INFO', label: 'Info' },
  { id: 'WARN', label: 'Warn' },
  { id: 'ERROR', label: 'Error' },
];

const LEVEL_STYLES: Record<JobEventLevel, { text: string; dot: string; label: string }> = {
  DEBUG: { text: 'text-text-faint', dot: 'bg-text-faint/60', label: 'Debug' },
  INFO: { text: 'text-text-dim', dot: 'bg-state-running', label: 'Info' },
  WARN: { text: 'text-state-cancelled', dot: 'bg-state-cancelled', label: 'Warn' },
  ERROR: { text: 'text-state-failed', dot: 'bg-state-failed', label: 'Error' },
};

/** How far back Clear history reaches; 0 is every line the filters match. */
const PURGE_AGES = [
  { id: '1', label: '1 day' },
  { id: '7', label: '7 days' },
  { id: '30', label: '30 days' },
  { id: '90', label: '90 days' },
  { id: '0', label: 'Any age' },
] as const;

/** Past this many characters a message is folded to two lines until opened — if it does not fit in them. */
const LONG_MESSAGE = 160;

/**
 * The columns, one template for the header and every line: select, time,
 * level, source, message, progress. Every track is a fixed width but the
 * message's, which is `minmax(0, 1fr)` and wraps — so a long error grows a
 * line downwards and never pushes the list sideways. On a phone the time,
 * level and source fold into a line above the message.
 */
const COLUMNS = clsx(
  'grid gap-x-3',
  'grid-cols-[1.25rem_minmax(0,1fr)]',
  'md:grid-cols-[1.25rem_6.75rem_4.5rem_11rem_minmax(0,1fr)]',
  'xl:grid-cols-[1.25rem_6.75rem_4.5rem_13rem_minmax(0,1fr)_2.75rem]',
);

/**
 * The structured log viewer.
 *
 * Every line carries the ids needed to answer "what did this run do" — job,
 * tool, workflow, node — so filtering is a query rather than a grep across
 * process output (docs/logging.md). Laid out like Jobs: the filters stay put
 * and the lines scroll under them, newest first.
 */
export default function LogsPage() {
  const [level, setLevel] = useState<JobEventLevel | 'ALL'>('ALL');
  const [search, setSearch] = useState('');
  const [toolId, setToolId] = useState('');
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [purgeDays, setPurgeDays] = useState(7);
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();

  const tools = useQuery({ queryKey: ['tools'], queryFn: api.tools.list, staleTime: 60_000 });
  const toolsById = useMemo(() => new Map((tools.data ?? []).map((tool) => [tool.id, tool])), [tools.data]);

  const logs = useQuery({
    queryKey: ['logs', level, search, toolId],
    queryFn: () =>
      api.logs.query({
        ...(level === 'ALL' ? {} : { level }),
        ...(search ? { q: search } : {}),
        ...(toolId ? { toolId } : {}),
        take: 200,
      }),
    refetchInterval: 4000,
  });

  const rows = useMemo(() => logs.data?.entries ?? [], [logs.data]);
  const selection = useRowSelection(rows);
  const filtered = level !== 'ALL' || search !== '' || toolId !== '';

  const removeMany = useMutation({
    mutationFn: api.logs.removeMany,
    onSuccess: (result) => {
      selection.clear();
      void queryClient.invalidateQueries({ queryKey: ['logs'] });
      toast.success(`Deleted ${result.deleted} log line${result.deleted === 1 ? '' : 's'}`);
    },
    onError: (cause: unknown) =>
      toast.error(cause instanceof Error ? cause.message : 'Could not delete those lines.'),
  });

  const deleteSelected = useCallback(async () => {
    const ids = selection.ids;
    if (ids.length === 0) return;
    const confirmed = await confirm({
      title: `Delete ${ids.length} log line${ids.length === 1 ? '' : 's'}?`,
      danger: true,
      confirmLabel: `Delete ${ids.length}`,
      // No caveat about running jobs here, unlike Jobs and Runs: a log line
      // holds no queue entry, no reservation and no bytes.
      body: 'The jobs themselves and everything they produced are untouched.',
    });
    if (confirmed) removeMany.mutate(ids);
  }, [selection, confirm, removeMany]);

  useSelectionKeys(selection.count, { onClear: selection.clear, onDelete: deleteSelected });

  // The purge deletes what the viewer is showing, described the same way — the
  // filters above map one-to-one onto the API's own filter.
  const purgeFilter = useMemo<PurgeLogsFilter>(
    () => ({
      ...(level === 'ALL' ? {} : { level }),
      ...(search ? { q: search } : {}),
      ...(toolId ? { toolId } : {}),
      ...(purgeDays > 0 ? { olderThanDays: purgeDays } : {}),
    }),
    [level, search, toolId, purgeDays],
  );

  const clearFilters = () => {
    setLevel('ALL');
    setSearch('');
    setToolId('');
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col p-4 sm:p-6">
      <PageHeader eyebrow="Observability" title="Logs" />

      {/* Search leads, because that is how a log is read; the level and the
          tool narrow it; Clear history sits apart at the end. */}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <label className="glass flex h-10 min-w-0 flex-[1_1_16rem] items-center gap-2 rounded-full pr-1.5 pl-3.5 transition-colors focus-within:border-signal/60">
          <Search size={15} className="shrink-0 text-text-faint" aria-hidden />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search messages"
            aria-label="Search log messages"
            className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-text placeholder:text-text-faint focus:outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {search ? (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="Clear the search"
              className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint transition-colors hover:bg-panel-raised/70 hover:text-text"
            >
              <X size={14} aria-hidden />
            </button>
          ) : null}
        </label>

        <div className="flex min-w-0 max-w-full flex-[1_1_auto] items-center gap-2">
          <Segmented
            label="Filter by level"
            value={level}
            onChange={setLevel}
            className="min-w-0 shrink!"
            segments={LEVELS.map((option) => ({ id: option.id, label: option.label }))}
          />

          <label className="glass relative flex h-10 shrink-0 items-center rounded-full transition-colors focus-within:border-signal/60">
            <span className="sr-only">Filter by tool</span>
            <select
              value={toolId}
              onChange={(event) => setToolId(event.target.value)}
              className="h-full max-w-[11rem] appearance-none truncate rounded-full bg-transparent pr-8 pl-3.5 text-[13px] font-medium text-text focus:outline-none"
            >
              <option value="">All tools</option>
              {tools.data?.map((tool) => (
                <option key={tool.id} value={tool.id}>
                  {tool.node.label || tool.name || tool.id}
                </option>
              ))}
            </select>
            <ChevronDown size={14} className="pointer-events-none absolute right-3 text-text-faint" aria-hidden />
          </label>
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
      </div>

      {selection.count > 0 ? (
        <div className="mb-3">
          <BulkBar
            count={selection.count}
            noun="line"
            onClear={selection.clear}
            onDelete={() => void deleteSelected()}
            pending={removeMany.isPending}
          />
        </div>
      ) : null}

      <div role="table" aria-label="Log lines" className="panel flex min-h-0 flex-1 flex-col overflow-hidden">
        <div role="rowgroup" className="shrink-0 border-b border-line-bright/25">
          <div role="row" className={clsx(COLUMNS, 'h-11 items-center px-4 text-xs font-medium text-text-faint')}>
            <span role="columnheader" className="flex">
              <SelectAllBox
                allSelected={selection.allSelected}
                someSelected={selection.count > 0}
                onToggle={selection.toggleAll}
                label="Select all visible log lines"
              />
            </span>
            <span role="columnheader" className="hidden md:block">Time</span>
            <span role="columnheader" className="hidden md:block">Level</span>
            <span role="columnheader" className="hidden md:block">Source</span>
            <span role="columnheader">Message</span>
            <span role="columnheader" className="hidden text-right xl:block">
              <span className="sr-only">Progress</span>
            </span>
          </div>
        </div>

        <div role="rowgroup" aria-busy={logs.isPending} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
          {logs.isPending ? (
            <LogRowsLoading />
          ) : logs.isError && !logs.data ? (
            <div role="row" className="flex flex-col items-center gap-3 px-4 py-16 text-center">
              <p role="cell" className="text-sm text-text">
                Couldn’t load the logs.
                <span className="mt-1 block text-xs text-text-dim">
                  {logs.error instanceof Error ? logs.error.message : 'The request failed.'}
                </span>
              </p>
              <button
                type="button"
                onClick={() => void logs.refetch()}
                className="flex h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium text-text-dim transition-colors hover:bg-panel-raised/70 hover:text-signal"
              >
                <RotateCw size={14} aria-hidden />
                Try again
              </button>
            </div>
          ) : rows.length === 0 ? (
            <div role="row" className="px-4 py-16 text-center text-sm text-text-dim">
              <span role="cell">
                {filtered ? (
                  <>
                    No lines match those filters.{' '}
                    <button type="button" onClick={clearFilters} className="text-signal hover:underline">
                      Show everything
                    </button>
                  </>
                ) : (
                  'Nothing logged yet. Every job writes its steps here as it runs.'
                )}
              </span>
            </div>
          ) : (
            rows.map((entry) => (
              <LogRow
                key={entry.id}
                entry={entry}
                toolName={toolsById.get(entry.toolId)?.node.label || toolsById.get(entry.toolId)?.name || entry.toolId}
                selected={selection.isSelected(entry.id)}
                onToggle={(shiftKey) => selection.toggle(entry.id, shiftKey)}
              />
            ))
          )}
        </div>

        <footer className="tabular flex shrink-0 items-center gap-2 border-t border-line-bright/25 px-4 py-2.5 text-xs text-text-faint">
          <span className="relative flex size-1.5" aria-hidden>
            <span className="pulse absolute inline-flex size-full rounded-full bg-state-completed" />
          </span>
          <span>
            {rows.length === 200 ? 'Latest 200 lines' : `${rows.length} line${rows.length === 1 ? '' : 's'}`} · newest first ·
            live
          </span>
          {selection.count > 0 ? <span className="text-signal">· {selection.count} selected</span> : null}
        </footer>
      </div>

      <PurgeDialog
        open={purgeOpen}
        onClose={() => setPurgeOpen(false)}
        title="Clear log history"
        noun="log line"
        filter={purgeFilter}
        describeFilter={[
          level === 'ALL' ? 'log lines' : `${LEVEL_STYLES[level].label.toLowerCase()} lines`,
          toolId ? `from ${toolId}` : null,
          search ? `matching “${search}”` : null,
          purgeDays > 0 ? `older than ${purgeDays} day${purgeDays === 1 ? '' : 's'}` : 'of any age',
        ]
          .filter(Boolean)
          .join(' ')}
        preview={api.logs.purgePreview}
        purge={api.logs.purge}
        onDone={(result) => {
          void queryClient.invalidateQueries({ queryKey: ['logs'] });
          toast.success(
            `Purged ${result.deleted} log line${result.deleted === 1 ? '' : 's'}${
              result.hasMore ? ' — more still match, run it again' : ''
            }`,
          );
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-text-faint">Logged more than</span>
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

/**
 * "09:17:05" with its milliseconds quieter, the day when it is not today, and
 * the full date on hover. `stacked` puts the day underneath (the Time column);
 * inline it follows the time (a phone's one-line header).
 */
function LogTime({ at, stacked = true }: { at: string; stacked?: boolean }) {
  const date = new Date(at);
  const today = new Date().toDateString() === date.toDateString();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return (
    <time dateTime={at} title={date.toLocaleString()} className="tabular font-code text-xs whitespace-nowrap text-text-dim">
      {time}
      <span className="text-text-faint">.{ms}</span>
      {/* An older line says which day, under its time rather than beside it:
          beside it, the date pushed the time into the Level column. */}
      {today || !stacked ? null : (
        <span className="block font-sans text-[11px] text-text-faint">
          {date.toLocaleDateString([], { day: 'numeric', month: 'short' })}
        </span>
      )}
      {today || stacked ? null : (
        <span className="font-sans text-text-faint"> · {date.toLocaleDateString([], { day: 'numeric', month: 'short' })}</span>
      )}
    </time>
  );
}

function LevelMark({ level }: { level: JobEventLevel }) {
  const style = LEVEL_STYLES[level];
  return (
    <span className={clsx('flex items-center gap-1.5 text-xs font-medium whitespace-nowrap', style.text)}>
      <span aria-hidden className={clsx('size-1.5 shrink-0 rounded-full', style.dot)} />
      {style.label}
    </span>
  );
}

/** Which job wrote the line, and — when it ran inside a workflow — which node of which run. */
function Source({ entry, toolName }: { entry: LogEntryDto; toolName: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2 text-xs">
      <Link
        href={`/jobs/${entry.jobId}`}
        title={`${entry.toolId} · job ${entry.jobId}`}
        className="min-w-0 truncate font-medium text-text-dim transition-colors hover:text-signal"
      >
        {toolName}
      </Link>
      {entry.workflowRunId ? (
        <Link
          href={`/runs/${entry.workflowRunId}`}
          title={`Open this run${entry.nodeId ? ` at ${entry.nodeId}` : ''}`}
          className="flex min-w-0 shrink items-center gap-1 text-signal/75 transition-colors hover:text-signal"
        >
          <Workflow size={12} className="shrink-0" aria-hidden />
          <span className="truncate">{entry.nodeId ?? 'run'}</span>
        </Link>
      ) : null}
    </span>
  );
}

function LogRow({
  entry,
  toolName,
  selected,
  onToggle,
}: {
  entry: LogEntryDto;
  toolName: string;
  selected: boolean;
  onToggle: (shiftKey: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const message = useRef<HTMLSpanElement | null>(null);
  const folded = useFolded(message, entry.message.length > LONG_MESSAGE && !open);
  const long = folded || open;
  const error = entry.level === 'ERROR';

  return (
    <div
      role="row"
      aria-selected={selected}
      className={clsx(
        COLUMNS,
        'items-baseline border-b border-line-bright/15 px-4 py-2.5 transition-colors duration-150 last:border-b-0 hover:bg-panel-raised/45',
        error && 'bg-state-failed/[0.035]',
        selected && 'bg-signal/7 hover:bg-signal/10',
      )}
    >
      <span role="cell" className="flex self-start pt-0.5">
        <input
          type="checkbox"
          checked={selected}
          aria-label={`Select log line: ${entry.message.slice(0, 60)}`}
          onChange={() => undefined}
          onClick={(event) => onToggle(event.shiftKey)}
          className="size-4 cursor-pointer accent-signal"
        />
      </span>

      <span role="cell" className="hidden md:block">
        <LogTime at={entry.createdAt} />
      </span>
      <span role="cell" className="hidden md:block">
        <LevelMark level={entry.level} />
      </span>
      <span role="cell" className="hidden min-w-0 md:block">
        <Source entry={entry} toolName={toolName} />
      </span>

      <span role="cell" className="min-w-0">
        {/* A phone has no columns: when, how loud and who, on one line above. */}
        <span className="mb-1 flex min-w-0 items-center gap-2 md:hidden">
          <LevelMark level={entry.level} />
          <LogTime at={entry.createdAt} stacked={false} />
          <span className="min-w-0 flex-1">
            <Source entry={entry} toolName={toolName} />
          </span>
        </span>
        <span
          ref={message}
          className={clsx(
            'block text-[13px] leading-5 break-words',
            error ? 'text-state-failed' : entry.level === 'DEBUG' ? 'text-text-dim' : 'text-text',
            entry.message.length > LONG_MESSAGE && !open && 'line-clamp-2',
          )}
        >
          {entry.message}
        </span>
        {long ? (
          <button
            type="button"
            onClick={() => setOpen((was) => !was)}
            aria-expanded={open}
            className="mt-0.5 text-xs font-medium text-text-faint transition-colors hover:text-signal"
          >
            {open ? 'Show less' : 'Show all'}
          </button>
        ) : null}
        {entry.progress ? (
          <span className="tabular mt-0.5 block text-xs text-text-faint xl:hidden">{entry.progress}%</span>
        ) : null}
      </span>

      <span role="cell" className="tabular hidden text-right text-xs text-text-faint xl:block">
        {entry.progress ? `${entry.progress}%` : null}
      </span>
    </div>
  );
}

/**
 * Whether a clamped message is actually cut off. Measured rather than guessed
 * from its length: a long message on a wide screen often fits in two lines,
 * and a "Show all" that shows nothing more is a broken promise.
 */
function useFolded(ref: React.RefObject<HTMLSpanElement | null>, clamped: boolean): boolean {
  const [folded, setFolded] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !clamped) {
      setFolded(false);
      return;
    }
    const measure = () => setFolded(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, clamped]);
  return folded;
}

/** Lines shaped like log lines — time, level, source, a message — while the first read lands. */
function LogRowsLoading() {
  return (
    <>
      {['w-1/3', 'w-2/3', 'w-1/2', 'w-3/4', 'w-2/5', 'w-1/2', 'w-3/5', 'w-1/4', 'w-2/3', 'w-1/3'].map((width, index) => (
        <div key={index} aria-hidden className={clsx(COLUMNS, 'items-center border-b border-line-bright/15 px-4 py-3')}>
          <Skeleton className="size-4 rounded" />
          <Skeleton className="hidden h-3 w-20 rounded-md md:block" />
          <Skeleton className="hidden h-3 w-12 rounded-md md:block" />
          <Skeleton className="hidden h-3 w-28 rounded-md md:block" />
          <div className="min-w-0 space-y-1.5">
            <Skeleton className="h-3 w-40 rounded-md md:hidden" />
            <Skeleton className={clsx('h-3.5 rounded-md', width)} />
          </div>
        </div>
      ))}
    </>
  );
}
