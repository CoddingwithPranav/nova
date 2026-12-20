'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Download, LayoutTemplate, Plus, Search, Send, Trash2, Upload, Workflow } from 'lucide-react';
import { importWorkflowSchema, type UpcomingPost, type WorkflowDto } from '@homelab/shared';
import clsx from 'clsx';
import { api } from '@/lib/api';
import { Segmented } from '@/components/ui/segmented';
import { gestureItem, useGestureFocused } from '@/components/gestures/gesture-focus';
import { useRowSelection, useSelectionKeys } from '@/lib/use-row-selection';
import { PageHeader } from '@/components/page-header';
import { formatRelativeTime } from '@/lib/format';
import { ScheduleBadge } from '@/components/schedules/schedule-badge';
import { TemplateGallery } from '@/components/templates/template-gallery';
import { TimetablePanel } from '@/components/schedules/timetable-panel';
import { RUN_STATE_STYLES } from '@/components/run-status';
import { BulkBar, SelectAllBox } from '@/components/bulk-bar';
import { useConfirm } from '@/components/ui/confirm';
import { NextPost, PublishingStrip } from '@/components/settings/publishing-strip';
import { saveJson, toDownloadName } from '@/lib/download';
import { Button } from '@/components/ui/button';
import { StopAllButton } from '@/components/automation-stop';
import { AnchoredCard, useMenuHover, type MenuAnchor } from '@/components/app-drawer';

/**
 * Active is what runs on its own: a workflow with a schedule switched on.
 * Everything else — paused, never scheduled, a one-off — is Inactive, out of
 * the way of the day's automations (the operator's ask, 2026-10-04).
 */
type AutomationTab = 'active' | 'inactive';
const TAB_KEY = 'automation.tab';
const isActive = (workflow: WorkflowDto) => workflow.schedule?.enabled === true;

export default function AutomationPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const confirm = useConfirm();

  const workflows = useQuery({ queryKey: ['workflows'], queryFn: api.workflows.list });
  // What is waiting to post, for the "next post" line on each card.
  const upcoming = useQuery({ queryKey: ['publishing-upcoming'], queryFn: () => api.settings.lab.publishingUpcoming(), refetchInterval: 15_000 });
  const runStats = useQuery({ queryKey: ['run-stats'], queryFn: api.runs.stats, refetchInterval: 15_000 });

  const create = useMutation({
    mutationFn: () => api.workflows.create({ name: 'Untitled workflow' }),
    onSuccess: (workflow) => router.push(`/automation/${workflow.id}`),
  });

  const importFile = useMutation({
    mutationFn: async (file: File) => {
      const parsed = importWorkflowSchema.safeParse(JSON.parse(await file.text()));
      if (!parsed.success) {
        throw new Error('That file is not an exported workflow.');
      }
      return api.workflows.import(parsed.data);
    },
    onSuccess: (workflow) => router.push(`/automation/${workflow.id}`),
    onError: (cause: unknown) =>
      setError(cause instanceof Error ? cause.message : 'Could not import that file.'),
  });

  const removeMany = useMutation({
    mutationFn: (ids: string[]) => api.workflows.removeMany(ids),
    onSuccess: (result) => {
      selection.clear();
      void queryClient.invalidateQueries({ queryKey: ['workflows'] });
      if (result.failed > 0) {
        const reasons = result.results
          .filter((entry) => !entry.deleted)
          .map((entry) => entry.error ?? 'unknown')
          .join('; ');
        setError(`${result.deleted} deleted, ${result.failed} could not be: ${reasons}`);
      }
    },
    onError: (cause: unknown) =>
      setError(cause instanceof Error ? cause.message : 'Could not delete those workflows.'),
  });

  const all = useMemo(() => workflows.data ?? [], [workflows.data]);
  const [tab, setTab] = useState<AutomationTab>('active');
  // Remembered per browser, read after mount so the first paint matches the server's.
  useEffect(() => {
    try {
      if (window.localStorage.getItem(TAB_KEY) === 'inactive') setTab('inactive');
    } catch {
      // Storage blocked: the default tab is fine.
    }
  }, []);
  const chooseTab = (next: AutomationTab) => {
    setTab(next);
    try {
      window.localStorage.setItem(TAB_KEY, next);
    } catch {
      // Not remembered; nothing else depends on it.
    }
  };
  const activeCount = useMemo(() => all.filter(isActive).length, [all]);
  const rows = useMemo(() => all.filter((workflow) => isActive(workflow) === (tab === 'active')), [all, tab]);
  // Selection, shift-range and the header checkbox now come from the shared
  // hook the Jobs, Runs and Logs pages use, so all four behave identically.
  // Over the visible tab only: a bulk delete never reaches what is not shown.
  const selection = useRowSelection(rows);
  const [query, setQuery] = useState('');
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return rows;
    return rows.filter((workflow) => words.every((word) => `${workflow.name} ${workflow.description ?? ''}`.toLowerCase().includes(word)));
  }, [rows, query]);

  const deleteSelected = useCallback(async () => {
    const ids = selection.ids;
    if (ids.length === 0) return;
    const names = rows
      .filter((workflow) => selection.isSelected(workflow.id))
      .map((workflow) => workflow.name);

    const confirmed = await confirm({
      title: `Delete ${ids.length} ${ids.length === 1 ? 'automation' : 'automations'}?`,
      danger: true,
      confirmLabel: `Delete ${ids.length}`,
      body: `This action cannot be undone. Their versions, run history and schedules go with them; the jobs those runs created are kept.\n\n${names.slice(0, 8).join('\n')}${names.length > 8 ? `\n… and ${names.length - 8} more` : ''}`,
    });
    if (confirmed) removeMany.mutate(ids);
  }, [selection, rows, confirm, removeMany]);

  useSelectionKeys(selection.count, { onClear: selection.clear, onDelete: deleteSelected });

  return (
    <>
      <PageHeader eyebrow="Automation" title="Automations">
        <RunsGoing stats={runStats.data} />
        {/* With the automations it stops (operator, 2026-10-31); it was on the Overview's Machine card. */}
        <StopAllButton />
        <PostingButton />
        <Button icon={<LayoutTemplate size={15} strokeWidth={1.75} />} onClick={() => setGalleryOpen(true)}>
          Templates
        </Button>
        <Button icon={<Upload size={15} strokeWidth={1.75} />} onClick={() => fileInput.current?.click()}>
          Import
        </Button>
        <Button variant="primary" icon={<Plus size={15} strokeWidth={2.25} />} onClick={() => create.mutate()} disabled={create.isPending}>
          New workflow
        </Button>
      </PageHeader>

      <input
        ref={fileInput}
        type="file"
        accept="application/json"
        className="sr-only"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) importFile.mutate(file);
        }}
      />

      {error ? (
        <p className="mb-4 rounded-2xl border border-state-failed/30 bg-state-failed/8 px-4 py-2.5 text-[13px] text-state-failed">
          {error}
        </p>
      ) : null}

      {workflows.isPending ? (
        <p className="eyebrow pulse">Loading workflows</p>
      ) : workflows.data?.length === 0 ? (
        <div className="panel flex flex-col items-center px-6 py-14 text-center">
          <span className="grid size-14 place-items-center rounded-[18px] border border-signal/25 bg-signal/12 text-signal">
            <Workflow className="size-6" strokeWidth={1.75} />
          </span>
          <h2 className="font-display mt-4 text-xl font-semibold text-text">No automations yet</h2>
          <p className="mt-1.5 max-w-md text-[13px] text-text-dim">
            An automation connects tools into a graph and runs it on a schedule. Every registered tool is already a
            node — start with Current Weather and see where it goes.
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            <Button variant="primary" icon={<Plus size={15} strokeWidth={2.25} />} onClick={() => create.mutate()}>
              Create your first automation
            </Button>
            <Button icon={<LayoutTemplate size={15} strokeWidth={1.75} />} onClick={() => setGalleryOpen(true)}>
              Start from a template
            </Button>
          </div>
        </div>
      ) : (
        <>
          <TimetablePanel workflows={all} />

          <div className="mb-4 flex flex-wrap items-center gap-2">
            <Segmented
              label="Automations"
              value={tab}
              onChange={(next) => {
                selection.clear();
                chooseTab(next);
              }}
              segments={[
                { id: 'active', label: 'Active', count: activeCount },
                { id: 'inactive', label: 'Inactive', count: all.length - activeCount },
              ]}
            />

            <label className="glass flex h-10 min-w-[200px] flex-1 items-center gap-2.5 rounded-xl px-4 focus-within:border-signal">
              <Search className="size-4 shrink-0 text-text-faint" aria-hidden />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search automations"
                aria-label="Search automations"
                className="min-w-0 flex-1 bg-transparent text-sm text-text placeholder:text-text-faint focus:outline-none [&::-webkit-search-cancel-button]:hidden"
              />
            </label>

            <label className="flex h-10 cursor-pointer items-center gap-2 rounded-full px-3 text-[13px] text-text-dim hover:text-text">
              <SelectAllBox
                allSelected={selection.allSelected}
                someSelected={selection.count > 0}
                onToggle={selection.toggleAll}
                label="Select all automations"
              />
              Select all
            </label>
          </div>

          {selection.count > 0 ? (
            <div className="mb-3">
              <BulkBar
                count={selection.count}
                noun="automation"
                onClear={selection.clear}
                onDelete={() => void deleteSelected()}
                pending={removeMany.isPending}
              />
            </div>
          ) : null}

          {shown.length === 0 ? (
            <p className="panel px-4 py-8 text-center text-[13px] text-text-dim">
              {query.trim()
                ? `Nothing in ${tab === 'active' ? 'Active' : 'Inactive'} matches “${query.trim()}”.`
                : tab === 'active'
                  ? 'Nothing runs on a schedule right now — open one and switch its schedule on.'
                  : 'Every automation has a schedule switched on.'}
            </p>
          ) : null}

          <ul className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
            {shown.map((workflow, position) => (
              <WorkflowCard
                key={workflow.id}
                workflow={workflow}
                position={position}
                selected={selection.isSelected(workflow.id)}
                selecting={selection.count > 0}
                onToggle={(shiftKey) => selection.toggle(workflow.id, shiftKey)}
                onChanged={() => void queryClient.invalidateQueries({ queryKey: ['workflows'] })}
                upcoming={upcoming.data}
              />
            ))}
          </ul>
        </>
      )}

      {galleryOpen ? <TemplateGallery onClose={() => setGalleryOpen(false)} /> : null}
    </>
  );
}

/**
 * Whether the click that toggled a box had shift held.
 *
 * React fires a checkbox's `change` on the native *click*, so the modifier is
 * on the event — but a space keypress reaches the same handler through a
 * synthesised click, and the type is only `Event`.
 */
function shiftHeld(event: Event): boolean {
  return event instanceof MouseEvent && event.shiftKey;
}

function WorkflowCard({
  workflow,
  position,
  selected,
  selecting,
  onToggle,
  onChanged,
  upcoming,
}: {
  workflow: WorkflowDto;
  /** Where this card sits in the list, for the roving gesture focus. */
  position: number;
  selected: boolean;
  /** Something is ticked, so every card shows its box. */
  selecting: boolean;
  onToggle: (shiftKey: boolean) => void;
  onChanged: () => void;
  upcoming: UpcomingPost[] | undefined;
}) {
  const confirm = useConfirm();
  const focused = useGestureFocused(position);
  const duplicate = useMutation({
    mutationFn: () => api.workflows.duplicate(workflow.id),
    onSuccess: onChanged,
  });
  const remove = useMutation({
    mutationFn: () => api.workflows.remove(workflow.id),
    onSuccess: onChanged,
  });

  const lastRun = workflow.lastRun;
  const runStyle = lastRun ? RUN_STATE_STYLES[lastRun.status] : null;
  const live = isActive(workflow);

  return (
    <li
      {...gestureItem}
      className={clsx(
        'panel group relative flex flex-col gap-3 p-4 transition-[border-color,background-color,transform] duration-150 hover:-translate-y-0.5 hover:border-signal/45',
        selected && 'border-signal/70 bg-signal/6',
        // A hand is on this card, which is not the same as it being ticked.
        focused && 'outline outline-2 outline-offset-2 outline-signal',
      )}
    >
      <div className="flex items-start gap-3">
        <span
          className={clsx(
            'grid size-11 shrink-0 place-items-center rounded-[14px] border',
            live ? 'border-signal/30 bg-signal/14 text-signal' : 'border-line-bright/50 bg-panel-raised/70 text-text-dim',
          )}
        >
          <Workflow className="size-5" strokeWidth={1.75} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-1 text-[15px] font-semibold text-text">
            {/* The card's one link, stretched over it; the box and the actions sit above. */}
            <Link href={`/automation/${workflow.id}`} className="after:absolute after:inset-0 after:rounded-[inherit] focus-visible:outline-none">
              {workflow.name}
            </Link>
          </h2>
          {/* Spec §13: a scheduled workflow says so without being opened. */}
          <ScheduleBadge schedule={workflow.schedule} className="mt-0.5" />
        </div>
        {/*
          The checkbox is a **sibling** of the link, never inside it: an input
          in an anchor is invalid HTML, unreachable by keyboard, and made every
          click a navigation to cancel — which put the tick a render behind.
        */}
        <input
          type="checkbox"
          checked={selected}
          aria-label={`Select ${workflow.name}`}
          // React fires a checkbox's change on the native *click*, so the
          // modifier is there — but read defensively, because a space
          // keypress reaches here too and carries no shift.
          onChange={(event) => onToggle(shiftHeld(event.nativeEvent))}
          className={clsx(
            'relative z-10 mt-1 size-4 shrink-0 cursor-pointer accent-signal transition-opacity focus-visible:opacity-100 pointer-coarse:opacity-100',
            selected || selecting ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
          )}
        />
      </div>

      <p className="line-clamp-2 min-h-[2.5em] text-[13px] leading-[1.25rem] text-text-dim">
        {workflow.description || 'No description.'}
      </p>

      <p className="tabular text-[11px] text-text-faint">
        {workflow.nodeCount} {workflow.nodeCount === 1 ? 'node' : 'nodes'} · v{workflow.version} · edited{' '}
        {formatRelativeTime(workflow.updatedAt)}
      </p>

      <div className="flex items-center gap-2 border-t border-line-bright/25 pt-3">
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          {lastRun && runStyle ? (
            <Link
              href={`/runs/${lastRun.id}`}
              className={clsx(
                'relative z-10 flex h-7 items-center gap-1.5 rounded-full border border-current/25 bg-current/8 px-2.5 text-[11px] font-medium transition-colors hover:bg-current/15',
                runStyle.text,
              )}
            >
              <span className={clsx('size-1.5 rounded-full', runStyle.dot, lastRun.status === 'RUNNING' && 'pulse')} aria-hidden />
              {runStyle.label} · {formatRelativeTime(lastRun.createdAt)}
            </Link>
          ) : (
            <span className="text-[11px] text-text-faint">Never run</span>
          )}
          <span className="relative z-10">
            <NextPost workflowId={workflow.id} upcoming={upcoming} />
          </span>
        </span>

        <div className="relative z-10 flex items-center gap-0.5 transition-opacity md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100 pointer-coarse:opacity-100">
          <IconAction label="Export" onClick={() => void exportWorkflow(workflow.id, workflow.name)}>
            <Download size={15} strokeWidth={1.75} />
          </IconAction>
          <IconAction label="Duplicate" onClick={() => duplicate.mutate()}>
            <Copy size={15} strokeWidth={1.75} />
          </IconAction>
          <IconAction
            label="Delete"
            danger
            onClick={() => {
              void confirm({
                title: 'Delete this automation?',
                danger: true,
                confirmLabel: 'Delete',
                body: (
                  <>
                    <span className="text-text">{workflow.name}</span> and its run history are
                    removed for good.
                  </>
                ),
              }).then((confirmed) => {
                if (confirmed) remove.mutate();
              });
            }}
          >
            <Trash2 size={15} strokeWidth={1.75} />
          </IconAction>
        </div>
      </div>
    </li>
  );
}

/** Scheduled runs going, as a pill in the header - there is no limit to wait on. */
function RunsGoing({ stats }: { stats: Record<string, number> | undefined }) {
  const going = stats?.['SCHEDULED_RUNNING'] ?? 0;
  return (
    <span className="glass flex h-9 items-center gap-2 rounded-full px-3.5 text-[13px] text-text-dim" title={`${going} scheduled runs going`}>
      <span className={clsx('size-1.5 rounded-full', going > 0 ? 'pulse bg-signal' : 'bg-text-faint')} aria-hidden />
      <span className="tabular font-semibold text-text">{stats ? going : '—'}</span> running
    </span>
  );
}

/** The publishing constraints, as a card from the header — the apps menu's pop-out. */
function PostingButton() {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useRef<HTMLButtonElement>(null);
  const anchor = useMemo<MenuAnchor>(() => ({ ref, align: 'end' }), []);
  const hover = useMenuHover(setOpen);
  return (
    <>
      <button
        ref={ref}
        type="button"
        onClick={(event) => setOpen((was) => ((event.nativeEvent as PointerEvent).pointerType === 'mouse' ? true : !was))}
        {...hover}
        aria-expanded={open}
        className="glass flex h-9 items-center gap-1.5 rounded-full px-4 text-[13px] font-semibold text-text transition-colors hover:border-signal/60"
      >
        <Send size={15} strokeWidth={1.75} />
        Posting
      </button>
      <AnchoredCard open={open} onClose={close} anchor={anchor} hover={hover} label="Posting">
        <PublishingStrip />
      </AnchoredCard>
    </>
  );
}

function IconAction({
  label,
  danger,
  onClick,
  children,
}: {
  label: string;
  danger?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={clsx(
        'grid size-8 place-items-center rounded-full text-text-faint transition-colors hover:bg-panel-raised/70',
        danger ? 'hover:text-state-failed' : 'hover:text-signal',
      )}
    >
      {children}
    </button>
  );
}

/**
 * Exports through a blob rather than a link to the API, so the download
 * carries the session cookie the same way every other request does.
 */
async function exportWorkflow(id: string, name: string): Promise<void> {
  saveJson(await api.workflows.exportOne(id), `${toDownloadName(name)}.workflow.json`);
}
