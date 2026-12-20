'use client';

import { useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { Bookmark, ListFilter, Search, X } from 'lucide-react';
import { CARD_TYPES, CARD_TYPE_IDS, DUE_FILTERS, PRIORITIES, PRIORITY_LABEL, isFilterEmpty, type CardFilter, type WbProjectDto, type WbUser } from '@homelab/shared';
import { TypeGlyph } from './atoms';

const DUE_LABEL: Record<(typeof DUE_FILTERS)[number], string> = { overdue: 'Overdue', today: 'Due today', week: 'Due this week', none: 'No due date' };

function toggle<T>(list: readonly T[] | undefined, value: T): T[] {
  const set = new Set(list ?? []);
  if (set.has(value)) set.delete(value);
  else set.add(value);
  return [...set];
}

/**
 * Search plus a handful of filter pills. Filters combine (AND across kinds,
 * OR within one), and any combination can be saved as a view.
 */
export function FilterBar({
  filter,
  onChange,
  users,
  project,
  onSave,
  trailing,
}: {
  filter: CardFilter;
  onChange: (filter: CardFilter) => void;
  users: WbUser[];
  project?: WbProjectDto;
  onSave?: (name: string) => void;
  trailing?: ReactNode;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const empty = isFilterEmpty(filter);
  const [showPills, setShowPills] = useState(false);
  const pillsVisible = showPills || !empty;
  const pill = (id: string, label: string, count: number) => (
    <button
      type="button"
      onClick={() => setOpen((was) => (was === id ? null : id))}
      className={clsx(
        'inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors',
        count ? 'border-signal/50 bg-signal/10 text-text' : 'border-line text-text-dim hover:border-line-bright hover:text-text',
      )}
    >
      {label}
      {count ? <span className="tabular rounded-full bg-signal/25 px-1.5 text-[10px] font-semibold">{count}</span> : null}
    </button>
  );
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex h-8 min-w-[180px] flex-1 items-center gap-2 rounded-full border border-line bg-panel px-3 focus-within:border-signal/60 sm:max-w-xs">
          <Search size={13} className="text-text-faint" />
          <input
            data-wb-search
            value={filter.q ?? ''}
            onChange={(event) => onChange({ ...filter, q: event.target.value || undefined })}
            placeholder="Filter cards  /"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-text outline-none placeholder:text-text-faint"
          />
        </label>
        {pillsVisible ? (
          <>
            {pill('type', 'Type', filter.types?.length ?? 0)}
            {pill('priority', 'Priority', filter.priorities?.length ?? 0)}
            {pill('assignee', 'Assignee', filter.assigneeIds?.length ?? 0)}
            {project?.labels.length ? pill('label', 'Label', filter.labelIds?.length ?? 0) : null}
            {pill('due', filter.due ? DUE_LABEL[filter.due] : 'Due', filter.due ? 1 : 0)}
          </>
        ) : (
          <button type="button" onClick={() => setShowPills(true)} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line px-3 text-xs text-text-dim hover:text-text">
            <ListFilter size={13} /> Filter
          </button>
        )}
        {!empty ? (
          <>
            <button type="button" onClick={() => onChange({})} className="inline-flex h-8 items-center gap-1 rounded-full px-2 text-xs text-text-faint hover:text-text">
              <X size={12} /> Clear
            </button>
            {onSave ? (
              <button
                type="button"
                onClick={() => {
                  const name = window.prompt('Name this view');
                  if (name?.trim()) onSave(name.trim());
                }}
                className="inline-flex h-8 items-center gap-1 rounded-full px-2 text-xs text-text-dim hover:text-signal"
              >
                <Bookmark size={12} /> Save view
              </button>
            ) : null}
          </>
        ) : null}
        <div className="ml-auto flex items-center gap-2">{trailing}</div>
      </div>
      {open ? (
        <div className="flex flex-wrap gap-1.5 rounded-2xl border border-line bg-panel p-2">
          {open === 'type'
            ? CARD_TYPE_IDS.map((type) => (
                <Option key={type} on={!!filter.types?.includes(type)} onClick={() => onChange({ ...filter, types: toggle(filter.types, type) })}>
                  <TypeGlyph type={type} size={12} /> {CARD_TYPES[type].label}
                </Option>
              ))
            : open === 'priority'
              ? PRIORITIES.map((priority) => (
                  <Option key={priority} on={!!filter.priorities?.includes(priority)} onClick={() => onChange({ ...filter, priorities: toggle(filter.priorities, priority) })}>
                    {PRIORITY_LABEL[priority]}
                  </Option>
                ))
              : open === 'assignee'
                ? [{ id: 'none', name: 'Unassigned' }, ...users].map((user) => (
                    <Option key={user.id} on={!!filter.assigneeIds?.includes(user.id)} onClick={() => onChange({ ...filter, assigneeIds: toggle(filter.assigneeIds, user.id) })}>
                      {user.name}
                    </Option>
                  ))
                : open === 'label'
                  ? project?.labels.map((label) => (
                      <Option key={label.id} on={!!filter.labelIds?.includes(label.id)} onClick={() => onChange({ ...filter, labelIds: toggle(filter.labelIds, label.id) })}>
                        {label.name}
                      </Option>
                    ))
                  : DUE_FILTERS.map((due) => (
                      <Option key={due} on={filter.due === due} onClick={() => onChange({ ...filter, due: filter.due === due ? undefined : due })}>
                        {DUE_LABEL[due]}
                      </Option>
                    ))}
        </div>
      ) : null}
    </div>
  );
}

function Option({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={clsx('inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors', on ? 'bg-signal/15 text-text ring-1 ring-signal/50' : 'text-text-dim hover:bg-panel-raised hover:text-text')}
    >
      {children}
    </button>
  );
}
