'use client';

import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { ArrowDownAZ, ArrowUpAZ, Bookmark, LayoutGrid, List, Search, Trash2, X } from 'lucide-react';
import { ARTIFACT_SORT_FIELDS, type ArtifactKind, type ListArtifactsQuery } from '@homelab/shared';
import { Button } from '@/components/ui/button';

const KINDS: Array<ArtifactKind | 'ALL'> = [
  'ALL',
  'IMAGE',
  'VIDEO',
  'AUDIO',
  'TEXT',
  'JSON',
  'OTHER',
];

const SORT_LABELS: Record<(typeof ARTIFACT_SORT_FIELDS)[number], string> = {
  createdAt: 'Date',
  bytes: 'Size',
  filename: 'Name',
};

export type FileFilters = Pick<ListArtifactsQuery, 'kind' | 'q' | 'sort' | 'order' | 'final' | 'bin'>;

export function FileToolbar({
  filters,
  onChange,
  view,
  onViewChange,
  selectedCount,
  onClearSelection,
  onDeleteSelected,
  deleting,
  onKeepSelected,
  keeping = false,
}: {
  filters: FileFilters;
  onChange: (next: FileFilters) => void;
  view: 'grid' | 'list';
  onViewChange: (view: 'grid' | 'list') => void;
  selectedCount: number;
  onClearSelection: () => void;
  onDeleteSelected: () => void;
  deleting: boolean;
  /** Offered in the Bin: takes the selection out of retention. */
  onKeepSelected?: () => void;
  keeping?: boolean;
}) {
  // The input is local so typing stays responsive; the query only moves when
  // the typing stops, which is what keeps this from being a request per keystroke.
  const [search, setSearch] = useState(filters.q ?? '');

  useEffect(() => setSearch(filters.q ?? ''), [filters.q]);

  useEffect(() => {
    const pending = setTimeout(() => {
      const next = search.trim();
      if (next !== (filters.q ?? '')) onChange({ ...filters, q: next || undefined });
    }, 250);
    return () => clearTimeout(pending);
  }, [search, filters, onChange]);

  return (
    <div className="mb-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="relative min-w-0 flex-1 sm:max-w-sm">
          <span className="sr-only">Search filenames</span>
          <Search
            size={15}
            strokeWidth={1.75}
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-text-faint"
          />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search filenames"
            className="glass h-10 w-full rounded-xl pr-4 pl-10 text-sm text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
          />
        </label>

        <div className="glass flex h-10 items-center gap-0.5 rounded-full pr-1 pl-1">
          <label className="sr-only" htmlFor="file-sort">
            Sort by
          </label>
          <select
            id="file-sort"
            value={filters.sort}
            onChange={(event) =>
              onChange({ ...filters, sort: event.target.value as FileFilters['sort'] })
            }
            className="h-8 rounded-full bg-transparent px-3 text-[13px] font-medium text-text focus:outline-none"
          >
            {ARTIFACT_SORT_FIELDS.map((field) => (
              <option key={field} value={field}>
                {SORT_LABELS[field]}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="ghost"
            aria-label={filters.order === 'desc' ? 'Sort ascending' : 'Sort descending'}
            onClick={() =>
              onChange({ ...filters, order: filters.order === 'desc' ? 'asc' : 'desc' })
            }
            icon={
              filters.order === 'desc' ? (
                <ArrowDownAZ size={14} strokeWidth={1.75} />
              ) : (
                <ArrowUpAZ size={14} strokeWidth={1.75} />
              )
            }
          />
        </div>

        <div className="glass ml-auto flex h-10 items-center gap-0.5 rounded-full p-1">
          <Button
            size="sm"
            variant="ghost"
            aria-label="Grid view"
            aria-pressed={view === 'grid'}
            onClick={() => onViewChange('grid')}
            className={view === 'grid' ? 'size-8 bg-panel-raised px-0 text-text shadow-[0_1px_3px_rgb(0_0_0/0.25)]' : 'size-8 px-0'}
            icon={<LayoutGrid size={14} strokeWidth={1.75} />}
          />
          <Button
            size="sm"
            variant="ghost"
            aria-label="List view"
            aria-pressed={view === 'list'}
            onClick={() => onViewChange('list')}
            className={view === 'list' ? 'size-8 bg-panel-raised px-0 text-text shadow-[0_1px_3px_rgb(0_0_0/0.25)]' : 'size-8 px-0'}
            icon={<List size={14} strokeWidth={1.75} />}
          />
        </div>
      </div>

      <div role="tablist" aria-label="Filter by kind" className="flex flex-wrap items-center gap-2">
        {/* The deliverables: what a run handed to its review or publisher. */}
        <button
          type="button"
          role="tab"
          aria-selected={Boolean(filters.final)}
          onClick={() => onChange({ ...filters, kind: undefined, final: filters.final ? undefined : true })}
          className={clsx(
            'h-9 rounded-full border px-4 text-[13px] font-semibold transition-colors',
            filters.final ? 'border-signal/50 bg-signal/15 text-signal' : 'border-line-bright/40 bg-panel/50 text-text-dim hover:text-signal',
          )}
        >
          Final
        </button>
        {/* What retention will delete on a clock: an unfinished run's files, a node test's. */}
        <button
          type="button"
          role="tab"
          aria-selected={Boolean(filters.bin)}
          onClick={() => onChange({ ...filters, kind: undefined, final: undefined, bin: filters.bin ? undefined : true })}
          className={clsx(
            'h-9 rounded-full border px-4 text-[13px] font-semibold transition-colors',
            filters.bin ? 'border-state-failed/50 bg-state-failed/15 text-state-failed' : 'border-line-bright/40 bg-panel/50 text-text-dim hover:text-state-failed',
          )}
        >
          Bin
        </button>
        <span className="glass flex h-10 max-w-full items-center gap-0.5 overflow-x-auto rounded-full p-1 [scrollbar-width:none]">
        {KINDS.map((option) => {
          const active = !filters.final && !filters.bin && (filters.kind ?? 'ALL') === option;
          return (
            <button
              key={option}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onChange({ ...filters, final: undefined, bin: undefined, kind: option === 'ALL' ? undefined : option })}
              className={clsx(
                'h-8 shrink-0 rounded-full border px-3.5 text-[13px] font-semibold capitalize transition-colors',
                active
                  ? 'border-line-bright/70 bg-panel-raised text-text shadow-[0_1px_3px_rgb(0_0_0/0.25)]'
                  : 'border-transparent text-text-dim hover:text-text',
              )}
            >
              {option === 'ALL' ? 'All' : option.toLowerCase()}
            </button>
          );
        })}
        </span>
      </div>

      {filters.bin ? (
        <p className="text-xs text-text-dim">
          Files of runs that failed or were cancelled, and of node tests. Each is deleted a day after its run ended unless
          you keep it.
        </p>
      ) : null}

      {selectedCount > 0 ? (
        <div className="panel flex flex-wrap items-center gap-2 px-3 py-2">
          <span className="tabular text-xs text-text">{selectedCount} selected</span>
          {filters.bin && onKeepSelected ? (
            <Button size="sm" onClick={onKeepSelected} disabled={keeping} icon={<Bookmark size={13} strokeWidth={1.75} />}>
              {keeping ? 'Keeping' : 'Keep'}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="danger"
            onClick={onDeleteSelected}
            disabled={deleting}
            icon={<Trash2 size={13} strokeWidth={1.75} />}
          >
            {deleting ? 'Deleting' : 'Delete'}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={onClearSelection}
            icon={<X size={13} strokeWidth={1.75} />}
          >
            Clear
          </Button>
        </div>
      ) : null}
    </div>
  );
}
