'use client';

import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { ArrowDown, ArrowUp, Columns3 } from 'lucide-react';
import {
  CARD_TYPES,
  PRIORITIES,
  PRIORITY_LABEL,
  formatMinutes,
  sortCards,
  type CardSort,
  type Priority,
  type WbCardDto,
  type WbProjectDto,
  type WbUser,
} from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { useToast } from '../ui/toast';
import { Avatar, DueChip, LabelChip, PriorityIcon, StatusDot, TypeGlyph } from './atoms';
import { useWbRefresh } from './use-workboard';

const COLUMNS = ['status', 'priority', 'assignee', 'due', 'labels', 'estimate', 'project', 'updated'] as const;
type Column = (typeof COLUMNS)[number];
const COLUMN_LABEL: Record<Column, string> = {
  status: 'Status',
  priority: 'Priority',
  assignee: 'Assignee',
  due: 'Due',
  labels: 'Labels',
  estimate: 'Estimate',
  project: 'Project',
  updated: 'Updated',
};
const SORT_OF: Partial<Record<Column | 'title' | 'key', CardSort>> = { priority: 'priority', due: 'dueDate', updated: 'updatedAt', title: 'title', key: 'key' };
const COLUMNS_KEY = 'wb.list.columns';

function savedColumns(): Column[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(COLUMNS_KEY) ?? 'null') as Column[] | null;
    if (Array.isArray(raw)) return raw.filter((column) => (COLUMNS as readonly string[]).includes(column));
  } catch {
    /* defaults */
  }
  return ['status', 'priority', 'assignee', 'due', 'labels'];
}

/**
 * The spreadsheet view: sortable columns, the columns you choose, inline
 * edits on status, priority, assignee and due date, and bulk actions over a
 * ticked selection.
 */
export function ListView({
  cards,
  projects,
  users,
  labels,
  today,
  showProject,
  onOpen,
}: {
  cards: WbCardDto[];
  projects: Map<string, WbProjectDto>;
  users: WbUser[];
  labels: Map<string, { name: string; color: string }>;
  today: string;
  showProject?: boolean;
  onOpen: (card: WbCardDto) => void;
}) {
  const refresh = useWbRefresh();
  const toast = useToast();
  const [columns, setColumns] = useState<Column[]>(() => (typeof window === 'undefined' ? ['status', 'priority', 'assignee', 'due', 'labels'] : savedColumns()));
  const [picker, setPicker] = useState(false);
  const [sort, setSort] = useState<{ by: CardSort; dir: 'asc' | 'desc' }>({ by: 'position', dir: 'asc' });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const usersById = useMemo(() => new Map(users.map((user) => [user.id, user])), [users]);
  const visible = showProject ? columns : columns.filter((column) => column !== 'project');
  const sorted = useMemo(() => {
    if (sort.by !== 'position') return sortCards(cards, sort.by, sort.dir);
    // Board order: by status position, then card position.
    const statusPos = (card: WbCardDto) => projects.get(card.projectId ?? '')?.statuses.find((status) => status.id === card.statusId)?.position ?? 0;
    return [...cards].sort((a, b) => statusPos(a) - statusPos(b) || a.position - b.position);
  }, [cards, sort, projects]);

  const patch = (card: WbCardDto, body: Parameters<typeof wb.updateCard>[1]) =>
    wb.updateCard(card.id, body).then(
      () => void refresh(),
      (error: Error) => toast.error(error.message),
    );
  const bulk = (body: Parameters<typeof wb.bulk>[0]['patch'], message: string) =>
    wb.bulk({ ids: [...selected], patch: body }).then(
      () => {
        toast.success(message);
        setSelected(new Set());
        void refresh();
      },
      (error: Error) => toast.error(error.message),
    );
  const setCols = (next: Column[]) => {
    setColumns(next);
    try {
      window.localStorage.setItem(COLUMNS_KEY, JSON.stringify(next));
    } catch {
      /* the choice just does not persist */
    }
  };

  const header = (id: Column | 'title' | 'key', label: string, className?: string) => {
    const by = SORT_OF[id];
    const active = by && sort.by === by;
    return (
      <th className={clsx('px-2 py-2 text-left text-[11px] font-medium text-text-faint', className)}>
        {by ? (
          <button
            type="button"
            onClick={() => setSort(active ? { by, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { by, dir: 'asc' })}
            className={clsx('inline-flex items-center gap-1 hover:text-text', active && 'text-text')}
          >
            {label}
            {active ? sort.dir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} /> : null}
          </button>
        ) : (
          label
        )}
      </th>
    );
  };

  const firstProject = cards.find((card) => card.projectId)?.projectId;
  const bulkStatuses = firstProject && cards.every((card) => card.projectId === firstProject) ? projects.get(firstProject)?.statuses ?? [] : [];

  return (
    <div className="space-y-2">
      <div className="flex min-h-9 flex-wrap items-center gap-2">
        {selected.size ? (
          <>
            <span className="text-xs font-semibold text-signal">{selected.size} selected</span>
            {bulkStatuses.length ? (
              <BulkSelect label="Move to" options={bulkStatuses.map((status) => ({ value: status.id, label: status.name }))} onPick={(statusId) => void bulk({ statusId }, 'Moved')} />
            ) : null}
            <BulkSelect label="Priority" options={PRIORITIES.map((priority) => ({ value: priority, label: PRIORITY_LABEL[priority] }))} onPick={(priority) => void bulk({ priority: priority as Priority }, 'Priority set')} />
            <BulkSelect label="Assign" options={[{ value: '', label: 'Unassigned' }, ...users.map((user) => ({ value: user.id, label: user.name }))]} onPick={(assigneeId) => void bulk({ assigneeId: assigneeId || null }, 'Assigned')} />
            <button type="button" onClick={() => void bulk({ archived: true }, 'Archived')} className="h-8 rounded-full border border-line px-3 text-xs text-text-dim hover:border-state-failed/60 hover:text-text">
              Archive
            </button>
            <button type="button" onClick={() => setSelected(new Set())} className="h-8 px-2 text-xs text-text-faint hover:text-text">
              Clear
            </button>
          </>
        ) : (
          <span className="text-xs text-text-faint">
            {cards.length} card{cards.length === 1 ? '' : 's'}
          </span>
        )}
        <div className="relative ml-auto">
          <button type="button" onClick={() => setPicker((was) => !was)} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line px-3 text-xs text-text-dim hover:text-text">
            <Columns3 size={13} /> Columns
          </button>
          {picker ? (
            <div className="glass absolute right-0 z-20 mt-1 w-44 rounded-2xl p-1.5">
              {COLUMNS.filter((column) => showProject || column !== 'project').map((column) => (
                <label key={column} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-text hover:bg-panel">
                  <input type="checkbox" checked={columns.includes(column)} onChange={() => setCols(columns.includes(column) ? columns.filter((entry) => entry !== column) : [...columns, column])} className="accent-[var(--color-signal)]" />
                  {COLUMN_LABEL[column]}
                </label>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div className="overflow-x-auto rounded-2xl border border-line">
        <table className="w-full min-w-[720px] border-collapse text-[13px]">
          <thead className="bg-panel/60">
            <tr className="border-b border-line">
              <th className="w-8 px-2">
                <input
                  type="checkbox"
                  aria-label="Select all"
                  checked={selected.size > 0 && selected.size === cards.length}
                  onChange={(event) => setSelected(event.target.checked ? new Set(cards.map((card) => card.id)) : new Set())}
                  className="accent-[var(--color-signal)]"
                />
              </th>
              {header('key', 'Key', 'w-24')}
              {header('title', 'Title')}
              {visible.map((column) => header(column, COLUMN_LABEL[column]))}
            </tr>
          </thead>
          <tbody>
            {sorted.map((card) => {
              const project = card.projectId ? projects.get(card.projectId) : undefined;
              const status = project?.statuses.find((entry) => entry.id === card.statusId);
              const done = status?.category === 'done' || status?.category === 'cancelled';
              return (
                <tr key={card.id} className={clsx('border-b border-line/60 transition-colors last:border-0 hover:bg-panel/60', selected.has(card.id) && 'bg-signal/[0.06]')}>
                  <td className="px-2">
                    <input
                      type="checkbox"
                      aria-label={`Select ${card.key ?? card.title}`}
                      checked={selected.has(card.id)}
                      onChange={() => setSelected((set) => (set.has(card.id) ? new Set([...set].filter((id) => id !== card.id)) : new Set([...set, card.id])))}
                      className="accent-[var(--color-signal)]"
                    />
                  </td>
                  <td className="tabular whitespace-nowrap px-2 py-1.5 text-[11px] text-text-faint">
                    <span className="inline-flex items-center gap-1.5">
                      <TypeGlyph type={card.type} size={13} />
                      {card.key ?? 'Inbox'}
                    </span>
                  </td>
                  <td className="max-w-0 px-2 py-1.5">
                    <button type="button" onClick={() => onOpen(card)} className={clsx('block w-full truncate text-left hover:text-signal', done ? 'text-text-faint line-through' : 'text-text')} title={`${CARD_TYPES[card.type].label}: ${card.title}`}>
                      {card.title}
                    </button>
                  </td>
                  {visible.map((column) => (
                    <td key={column} className="whitespace-nowrap px-2 py-1">
                      {column === 'status' ? (
                        project ? (
                          <InlineSelect
                            value={card.statusId ?? ''}
                            options={project.statuses.map((entry) => ({ value: entry.id, label: entry.name }))}
                            onChange={(statusId) => void patch(card, { statusId })}
                            display={
                              status ? (
                                <span className="inline-flex items-center gap-1.5 text-xs text-text-dim">
                                  <StatusDot color={status.color} category={status.category} /> {status.name}
                                </span>
                              ) : null
                            }
                          />
                        ) : (
                          <span className="text-xs text-text-faint">Inbox</span>
                        )
                      ) : column === 'priority' ? (
                        <InlineSelect
                          value={card.priority}
                          options={PRIORITIES.map((priority) => ({ value: priority, label: PRIORITY_LABEL[priority] }))}
                          onChange={(priority) => void patch(card, { priority: priority as Priority })}
                          display={
                            <span className="inline-flex items-center gap-1.5 text-xs text-text-dim">
                              <PriorityIcon priority={card.priority} size={13} /> {card.priority === 'none' ? '' : PRIORITY_LABEL[card.priority]}
                            </span>
                          }
                        />
                      ) : column === 'assignee' ? (
                        <InlineSelect
                          value={card.assigneeId ?? ''}
                          options={[{ value: '', label: 'Unassigned' }, ...users.map((user) => ({ value: user.id, label: user.name }))]}
                          onChange={(assigneeId) => void patch(card, { assigneeId: assigneeId || null })}
                          display={
                            card.assigneeId ? (
                              <span className="inline-flex items-center gap-1.5 text-xs text-text-dim">
                                <Avatar user={usersById.get(card.assigneeId)} size={18} /> {usersById.get(card.assigneeId)?.name.split(' ')[0]}
                              </span>
                            ) : (
                              <span className="text-xs text-text-faint">—</span>
                            )
                          }
                        />
                      ) : column === 'due' ? (
                        <label className="relative inline-flex min-w-16 cursor-pointer items-center">
                          {card.dueDate ? <DueChip iso={card.dueDate} today={today} done={done} /> : <span className="text-xs text-text-faint">—</span>}
                          <input type="date" value={card.dueDate?.slice(0, 10) ?? ''} onChange={(event) => void patch(card, { dueDate: event.target.value || null })} aria-label="Due date" className="absolute inset-0 cursor-pointer opacity-0" />
                        </label>
                      ) : column === 'labels' ? (
                        <span className="flex gap-1">
                          {card.labelIds.slice(0, 2).map((id) => {
                            const label = labels.get(id);
                            return label ? <LabelChip key={id} label={label} /> : null;
                          })}
                        </span>
                      ) : column === 'estimate' ? (
                        <span className="tabular text-xs text-text-dim">{card.estimateMinutes ? formatMinutes(card.estimateMinutes) : '—'}</span>
                      ) : column === 'project' ? (
                        <span className="text-xs text-text-dim">{project?.name ?? 'Inbox'}</span>
                      ) : (
                        <span className="tabular text-xs text-text-faint">{new Date(card.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
                      )}
                    </td>
                  ))}
                </tr>
              );
            })}
            {sorted.length === 0 ? (
              <tr>
                <td colSpan={3 + visible.length} className="px-4 py-10 text-center text-[13px] text-text-faint">
                  No cards match. Press C to capture one.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function InlineSelect({ value, options, onChange, display }: { value: string; options: { value: string; label: string }[]; onChange: (value: string) => void; display: React.ReactNode }) {
  return (
    <label className="relative inline-flex min-h-7 min-w-16 cursor-pointer items-center rounded-lg px-1 hover:bg-panel-raised">
      {display}
      <select value={value} onChange={(event) => onChange(event.target.value)} className="absolute inset-0 cursor-pointer opacity-0">
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function BulkSelect({ label, options, onPick }: { label: string; options: { value: string; label: string }[]; onPick: (value: string) => void }) {
  return (
    <select value="__" onChange={(event) => event.target.value !== '__' && onPick(event.target.value)} className="h-8 rounded-full border border-line bg-panel px-3 text-xs text-text">
      <option value="__" disabled>
        {label}…
      </option>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
