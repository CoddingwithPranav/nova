'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Archive,
  ArchiveRestore,
  Check,
  Clock,
  Copy,
  Link2,
  Paperclip,
  Plus,
  Star,
  Target,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import {
  CARD_TYPES,
  CARD_TYPE_IDS,
  PRIORITIES,
  PRIORITY_LABEL,
  RELATION_KINDS,
  RELATION_LABEL,
  SEVERITIES,
  formatMinutes,
  parseDuration,
  type CardFieldSpec,
  type CardType,
  type Priority,
  type RelationKind,
  type Severity,
  type WbCardDetailDto,
  type WbCardDto,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { wb } from '@/lib/workboard-api';
import { formatBytes, formatRelativeTime } from '@/lib/format';
import { Markdown } from '../ui/markdown';
import { useToast } from '../ui/toast';
import { useConfirm } from '../ui/confirm';
import { Glyph, tone } from '../glyph';
import { Avatar, PriorityIcon, StatusDot, TypeGlyph } from './atoms';
import { useWbRefresh, useWorkboard } from './use-workboard';

const ACTIVITY_TEXT: Record<string, (data: Record<string, unknown>) => string> = {
  'card.created': () => 'created the card',
  'card.status': (data) => `moved it from ${data['from'] ?? '—'} to ${data['to'] ?? '—'}`,
  'card.assigned': () => 'changed the assignee',
  'card.updated': (data) => `updated ${((data['fields'] as string[] | undefined) ?? []).join(', ') || 'the card'}`,
  'card.commented': () => 'commented',
  'card.archived': () => 'archived it',
  'card.restored': () => 'restored it',
  'card.converted': (data) => `converted it into a ${String(data['to'] ?? '').toLowerCase()}`,
  'card.moved_project': () => 'moved it to another project',
  'checklist.added': (data) => `added “${data['text']}” to the checklist`,
  'checklist.checked': (data) => `checked “${data['text']}”`,
  'checklist.unchecked': (data) => `unchecked “${data['text']}”`,
  'attachment.added': (data) => `attached ${data['name']}`,
  'relation.added': (data) => `linked a card (${String(data['kind']).replace('_', ' ')})`,
  'time.logged': (data) => `logged ${formatMinutes(Number(data['minutes']))}`,
};

/**
 * One card, in full, in a drawer over whatever page opened it. Every field
 * saves as it changes — there is no Save button to forget — and the card's
 * key is in the URL, so the drawer is a link.
 */
export function CardDrawer({ idOrKey, onClose, onOpen }: { idOrKey: string; onClose: () => void; onOpen: (key: string) => void }) {
  const lab = useWorkboard();
  const refresh = useWbRefresh();
  const toast = useToast();
  const query = useQuery({ queryKey: ['wb', 'card', idOrKey], queryFn: () => wb.card(idOrKey) });
  const card = query.data;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const update = useMutation({
    mutationFn: (patch: Parameters<typeof wb.updateCard>[1]) => wb.updateCard(card!.id, patch),
    onSuccess: () => refresh(),
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <>
      <div className="fixed inset-0 z-40 bg-ink/50 backdrop-blur-[2px] panel-in" onClick={onClose} aria-hidden />
      <aside
        role="dialog"
        aria-label={card ? `${card.key ?? 'Inbox'} ${card.title}` : 'Card'}
        className="glass panel-in fixed inset-y-2 right-2 z-50 flex w-[min(760px,calc(100vw-1rem))] flex-col overflow-hidden rounded-[22px]"
      >
        {!card ? (
          <div className="flex flex-1 items-center justify-center">
            {query.error ? <p className="text-sm text-state-failed">{query.error.message}</p> : <span className="eyebrow pulse">Opening card</span>}
          </div>
        ) : (
          <DrawerBody card={card} lab={lab} update={(patch) => update.mutate(patch)} onClose={onClose} onOpen={onOpen} reload={() => void query.refetch()} />
        )}
      </aside>
    </>
  );
}

type Lab = ReturnType<typeof useWorkboard>;

function DrawerBody({
  card,
  lab,
  update,
  onClose,
  onOpen,
  reload,
}: {
  card: WbCardDetailDto;
  lab: Lab;
  update: (patch: Parameters<typeof wb.updateCard>[1]) => void;
  onClose: () => void;
  onOpen: (key: string) => void;
  reload: () => void;
}) {
  const refresh = useWbRefresh();
  const toast = useToast();
  const confirm = useConfirm();
  const project = card.projectId ? lab.projects.get(card.projectId) : undefined;
  const status = card.statusId ? lab.statuses.get(card.statusId) : undefined;
  const allProjects = [...lab.projects.values()];
  const after = () => {
    reload();
    void refresh();
  };
  const act = <T,>(promise: Promise<T>, message?: string) =>
    promise.then(
      (value) => {
        after();
        if (message) toast.success(message);
        return value;
      },
      (error: Error) => {
        toast.error(error.message);
        throw error;
      },
    );

  const [title, setTitle] = useState(card.title);
  useEffect(() => setTitle(card.title), [card.title]);
  const favorite = lab.favorites.has(`card:${card.id}`);
  const [focusIds, setFocusIds] = useState<string[] | null>(null);
  useQuery({ queryKey: ['wb', 'focus'], queryFn: async () => {
    const focus = await wb.focus();
    setFocusIds(focus.map((entry) => entry.id));
    return focus;
  } });
  const inFocus = focusIds?.includes(card.id) ?? false;
  // The essentials first; the rest opens on request, or by itself when it already holds something.
  const [more, setMore] = useState(() => card.relations.length > 0 || card.timeEntries.length > 0 || !!card.startDate || !!card.estimateMinutes || !!card.milestoneId);

  return (
    <>
      <header className="flex items-center gap-2 border-b border-line px-4 py-3">
        <TypeGlyph type={card.type} boxed size={14} />
        <span className="tabular text-xs font-semibold text-text-dim">{card.key ?? 'Idea Inbox'}</span>
        {project ? <span className="truncate text-xs text-text-faint">· {project.name}</span> : null}
        <div className="ml-auto flex items-center gap-1">
          <IconButton
            label={inFocus ? 'Remove from Daily Focus' : 'Add to Daily Focus'}
            active={inFocus}
            onClick={() => void act(inFocus ? wb.removeFocus(card.id) : wb.addFocus(card.id), inFocus ? 'Removed from focus' : 'Added to Daily Focus').then((list) => setFocusIds(list.map((entry) => entry.id)))}
          >
            <Target size={15} />
          </IconButton>
          <IconButton label={favorite ? 'Unfavorite' : 'Favorite'} active={favorite} onClick={() => void act(wb.toggleFavorite('card', card.id))}>
            <Star size={15} fill={favorite ? 'currentColor' : 'none'} />
          </IconButton>
          <IconButton
            label="Copy link"
            onClick={() => {
              void navigator.clipboard.writeText(`${window.location.origin}/workboard?card=${card.key ?? card.id}`);
              toast.success('Link copied');
            }}
          >
            <Copy size={15} />
          </IconButton>
          {card.archivedAt ? (
            <>
              <IconButton label="Restore" onClick={() => void act(wb.updateCard(card.id, { archived: false }), 'Restored')}>
                <ArchiveRestore size={15} />
              </IconButton>
              <IconButton
                label="Delete for good"
                danger
                onClick={async () => {
                  if (await confirm({ title: 'Delete this card for good?', body: 'Its comments, checklist and history go with it.', confirmLabel: 'Delete', danger: true })) {
                    await act(wb.deleteCard(card.id), 'Deleted');
                    onClose();
                  }
                }}
              >
                <Trash2 size={15} />
              </IconButton>
            </>
          ) : (
            <IconButton label="Archive" onClick={() => void act(wb.updateCard(card.id, { archived: true }), 'Archived').then(onClose)}>
              <Archive size={15} />
            </IconButton>
          )}
          <IconButton label="Close" onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 overflow-y-auto md:grid-cols-[minmax(0,1fr)_230px]">
        <div className="min-w-0 space-y-6 px-5 py-4">
          <textarea
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => title.trim() && title.trim() !== card.title && update({ title: title.trim() })}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                (event.target as HTMLTextAreaElement).blur();
              }
            }}
            rows={1}
            aria-label="Title"
            className="field-sizing-content w-full resize-none bg-transparent font-display text-[22px] font-semibold leading-tight text-text outline-none placeholder:text-text-faint"
          />

          {card.type === 'IDEA' ? <ConvertBar card={card} lab={lab} onConverted={(key) => (after(), onOpen(key))} /> : null}
          {!card.projectId ? (
            <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-dashed border-line-bright/70 px-3 py-2.5 text-[13px] text-text-dim">
              <span>This lives in the Idea Inbox.</span>
              <select
                aria-label="Move to project"
                defaultValue=""
                onChange={(event) => event.target.value && update({ projectId: event.target.value })}
                className="h-8 rounded-full border border-line bg-panel px-3 text-xs text-text"
              >
                <option value="">Move to a project…</option>
                {allProjects.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <Description card={card} onSave={(description) => update({ description })} />
          <TypeFields card={card} onSave={(fields) => update({ fields })} />
          <Checklist card={card} act={act} />
          <Attachments card={card} act={act} />
          <Comments card={card} lab={lab} act={act} />
          {more ? (
            <>
              <Relations card={card} act={act} onOpen={onOpen} />
              <Activity card={card} lab={lab} />
            </>
          ) : null}
          <button type="button" onClick={() => setMore((was) => !was)} className="text-[12px] text-text-faint hover:text-signal">
            {more ? 'Fewer details' : 'More details — links, history, dates, time'}
          </button>
        </div>

        <aside className="space-y-4 border-t border-line px-4 py-4 md:border-l md:border-t-0">
          <Prop label="Status">
            {project ? (
              <Select
                value={card.statusId ?? ''}
                onChange={(value) => update({ statusId: value })}
                options={project.statuses.map((option) => ({ value: option.id, label: option.name, icon: <StatusDot color={option.color} category={option.category} /> }))}
                leading={status ? <StatusDot color={status.color} category={status.category} /> : null}
              />
            ) : (
              <span className="text-xs text-text-faint">Inbox — no status yet</span>
            )}
          </Prop>
          <Prop label="Type">
            <Select
              value={card.type}
              onChange={(value) => update({ type: value as CardType })}
              options={CARD_TYPE_IDS.map((type) => ({ value: type, label: CARD_TYPES[type].label, icon: <TypeGlyph type={type} size={13} /> }))}
              leading={<TypeGlyph type={card.type} size={13} />}
            />
          </Prop>
          <Prop label="Priority">
            <Select
              value={card.priority}
              onChange={(value) => update({ priority: value as Priority })}
              options={PRIORITIES.map((priority) => ({ value: priority, label: PRIORITY_LABEL[priority], icon: <PriorityIcon priority={priority} size={13} /> }))}
              leading={<PriorityIcon priority={card.priority} size={13} />}
            />
          </Prop>
          {card.type === 'BUG' ? (
            <Prop label="Severity">
              <Select
                value={card.severity ?? ''}
                onChange={(value) => update({ severity: (value || null) as Severity | null })}
                options={[{ value: '', label: 'Not set' }, ...SEVERITIES.map((severity) => ({ value: severity, label: severity[0]!.toUpperCase() + severity.slice(1) }))]}
              />
            </Prop>
          ) : null}
          <Prop label="Assignee">
            <Select
              value={card.assigneeId ?? ''}
              onChange={(value) => update({ assigneeId: value || null })}
              options={[{ value: '', label: 'Unassigned' }, ...lab.data!.users.map((user) => ({ value: user.id, label: user.name, icon: <Avatar user={user} size={18} /> }))]}
              leading={card.assigneeId ? <Avatar user={lab.users.get(card.assigneeId)} size={18} /> : null}
            />
          </Prop>
          <Prop label="Due date">
            <DateInput value={card.dueDate} onChange={(value) => update({ dueDate: value })} />
          </Prop>
          {more ? (
            <>
          <Prop label="Start date">
            <DateInput value={card.startDate} onChange={(value) => update({ startDate: value })} />
          </Prop>
          <Prop label="Estimate">
            <DurationInput value={card.estimateMinutes} onChange={(value) => update({ estimateMinutes: value })} />
          </Prop>
          {project?.milestones.length ? (
            <Prop label="Milestone">
              <Select
                value={card.milestoneId ?? ''}
                onChange={(value) => update({ milestoneId: value || null })}
                options={[{ value: '', label: 'None' }, ...project.milestones.map((milestone) => ({ value: milestone.id, label: milestone.name }))]}
              />
            </Prop>
          ) : null}
          {project ? (
            <Prop label="Labels">
              <div className="flex flex-wrap gap-1">
                {project.labels.map((label) => {
                  const on = card.labelIds.includes(label.id);
                  return (
                    <button
                      key={label.id}
                      type="button"
                      onClick={() => update({ labelIds: on ? card.labelIds.filter((id) => id !== label.id) : [...card.labelIds, label.id] })}
                      className={clsx('inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px] transition-colors', on ? 'border-transparent text-text' : 'border-line text-text-faint hover:text-text-dim')}
                      style={on ? { background: `color-mix(in oklab, ${tone(label.color)} 18%, transparent)` } : undefined}
                    >
                      <span className="size-1.5 rounded-full" style={{ background: tone(label.color) }} />
                      {label.name}
                    </button>
                  );
                })}
              </div>
            </Prop>
          ) : null}
          <TimeLog card={card} act={act} />
            </>
          ) : null}
          <div className="space-y-1 border-t border-line pt-3 text-[11px] text-text-faint">
            <div>Reported by {lab.users.get(card.reporterId)?.name ?? 'someone'}</div>
            <div>Created {formatRelativeTime(card.createdAt)}</div>
            <div>Updated {formatRelativeTime(card.updatedAt)}</div>
            {card.completedAt ? <div className="text-state-completed">Done {formatRelativeTime(card.completedAt)}</div> : null}
          </div>
        </aside>
      </div>
    </>
  );
}

function IconButton({ label, onClick, children, active, danger }: { label: string; onClick: () => void; children: ReactNode; active?: boolean; danger?: boolean }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        'flex size-8 items-center justify-center rounded-full transition-colors',
        active ? 'text-signal' : danger ? 'text-text-faint hover:text-state-failed' : 'text-text-faint hover:bg-panel hover:text-text',
      )}
    >
      {children}
    </button>
  );
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-medium text-text-faint">{label}</div>
      {children}
    </div>
  );
}

function Select({ value, onChange, options, leading }: { value: string; onChange: (value: string) => void; options: { value: string; label: string; icon?: ReactNode }[]; leading?: ReactNode }) {
  return (
    <label className="relative flex h-8 items-center gap-2 rounded-xl border border-line bg-panel px-2.5 text-[13px] text-text transition-colors focus-within:border-signal/60 hover:border-line-bright">
      {leading}
      <span className="min-w-0 flex-1 truncate">{options.find((option) => option.value === value)?.label ?? '—'}</span>
      <Glyph name="list" size={12} className="text-text-faint" />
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

function DateInput({ value, onChange }: { value: string | null; onChange: (value: string | null) => void }) {
  return (
    <div className="flex items-center gap-1">
      <input
        type="date"
        value={value ? value.slice(0, 10) : ''}
        onChange={(event) => onChange(event.target.value || null)}
        className="h-8 min-w-0 flex-1 rounded-xl border border-line bg-panel px-2.5 text-[13px] text-text [color-scheme:inherit] focus:border-signal/60 focus:outline-none"
      />
      {value ? (
        <button type="button" aria-label="Clear date" onClick={() => onChange(null)} className="text-text-faint hover:text-text">
          <X size={13} />
        </button>
      ) : null}
    </div>
  );
}

function DurationInput({ value, onChange }: { value: number | null; onChange: (value: number | null) => void }) {
  const [text, setText] = useState(value ? formatMinutes(value) : '');
  useEffect(() => setText(value ? formatMinutes(value) : ''), [value]);
  return (
    <input
      value={text}
      placeholder="e.g. 1h 30m"
      onChange={(event) => setText(event.target.value)}
      onBlur={() => {
        const minutes = text.trim() ? parseDuration(text) : null;
        if (minutes !== value) onChange(minutes);
      }}
      className="h-8 w-full rounded-xl border border-line bg-panel px-2.5 text-[13px] text-text placeholder:text-text-faint focus:border-signal/60 focus:outline-none"
    />
  );
}

function Section({ title, count, action, children }: { title: string; count?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="text-[13px] font-semibold text-text">{title}</h3>
        {count ? <span className="tabular text-[11px] text-text-faint">{count}</span> : null}
        <div className="ml-auto">{action}</div>
      </div>
      {children}
    </section>
  );
}

function Description({ card, onSave }: { card: WbCardDetailDto; onSave: (value: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(card.description);
  useEffect(() => setText(card.description), [card.description]);
  return (
    <Section title="Description">
      {editing ? (
        <textarea
          autoFocus
          value={text}
          onChange={(event) => setText(event.target.value)}
          onBlur={() => {
            setEditing(false);
            if (text !== card.description) onSave(text);
          }}
          placeholder="What is this about? Markdown works."
          className="field-sizing-content min-h-28 w-full resize-y rounded-2xl border border-signal/50 bg-panel px-3 py-2 text-[13px] leading-relaxed text-text outline-none"
        />
      ) : (
        <button type="button" onClick={() => setEditing(true)} className="block w-full rounded-2xl px-3 py-2 text-left text-[13px] leading-relaxed transition-colors hover:bg-panel">
          {card.description.trim() ? <Markdown>{card.description}</Markdown> : <span className="text-text-faint">Add a description…</span>}
        </button>
      )}
    </Section>
  );
}

function TypeFields({ card, onSave }: { card: WbCardDetailDto; onSave: (fields: Record<string, unknown>) => void }) {
  const spec = CARD_TYPES[card.type];
  if (spec.fields.length === 0) return null;
  const save = (key: string, value: unknown) => onSave({ ...card.fields, [key]: value });
  return (
    <Section title={`${spec.label} details`}>
      <div className="space-y-3">
        {spec.fields.map((field) => (
          <FieldEditor key={`${card.id}:${field.key}`} field={field} value={card.fields[field.key]} onSave={(value) => save(field.key, value)} />
        ))}
      </div>
    </Section>
  );
}

function FieldEditor({ field, value, onSave }: { field: CardFieldSpec; value: unknown; onSave: (value: unknown) => void }) {
  const initial = field.kind === 'list' ? (Array.isArray(value) ? (value as string[]).join('\n') : '') : typeof value === 'string' ? value : '';
  const [text, setText] = useState(initial);
  const commit = () => {
    const next = field.kind === 'list' ? text.split('\n').map((line) => line.trim()).filter(Boolean) : text;
    if (JSON.stringify(next) !== JSON.stringify(field.kind === 'list' ? (value ?? []) : (value ?? ''))) onSave(next);
  };
  return (
    <label className="block space-y-1">
      <span className="text-[11px] font-medium text-text-faint">
        {field.label}
        {field.kind === 'list' ? ' · one per line' : ''}
      </span>
      {field.kind === 'select' ? (
        <select
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => onSave(event.target.value)}
          className="h-8 w-full rounded-xl border border-line bg-panel px-2.5 text-[13px] text-text"
        >
          <option value="">Not set</option>
          {field.options?.map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
      ) : field.kind === 'text' ? (
        <input value={text} placeholder={field.placeholder} onChange={(event) => setText(event.target.value)} onBlur={commit} className="h-8 w-full rounded-xl border border-line bg-panel px-2.5 text-[13px] text-text placeholder:text-text-faint focus:border-signal/60 focus:outline-none" />
      ) : (
        <textarea
          value={text}
          placeholder={field.placeholder}
          onChange={(event) => setText(event.target.value)}
          onBlur={commit}
          className="field-sizing-content min-h-16 w-full resize-y rounded-xl border border-line bg-panel px-2.5 py-1.5 text-[13px] leading-relaxed text-text placeholder:text-text-faint focus:border-signal/60 focus:outline-none"
        />
      )}
    </label>
  );
}

type Act = <T>(promise: Promise<T>, message?: string) => Promise<T>;

function Checklist({ card, act }: { card: WbCardDetailDto; act: Act }) {
  const [text, setText] = useState('');
  const done = card.checklistItems.filter((item) => item.done).length;
  const total = card.checklistItems.length;
  return (
    <Section title="Checklist" count={total ? `${done}/${total}` : undefined}>
      {total ? (
        <div className="h-1 overflow-hidden rounded-full bg-line">
          <div className="h-full rounded-full bg-state-completed transition-[width] duration-300" style={{ width: `${(done / total) * 100}%` }} />
        </div>
      ) : null}
      <ul className="space-y-0.5">
        {card.checklistItems.map((item) => (
          <li key={item.id} className="group flex items-center gap-2 rounded-lg px-1 py-1 hover:bg-panel">
            <button
              type="button"
              aria-label={item.done ? 'Uncheck' : 'Check'}
              onClick={() => void act(wb.updateChecklist(item.id, { done: !item.done }))}
              className={clsx('flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors', item.done ? 'border-state-completed bg-state-completed text-ink' : 'border-line-bright hover:border-signal')}
            >
              {item.done ? <Check size={11} strokeWidth={3} /> : null}
            </button>
            <span className={clsx('min-w-0 flex-1 text-[13px]', item.done ? 'text-text-faint line-through' : 'text-text')}>{item.text}</span>
            <button type="button" aria-label="Remove" onClick={() => void act(wb.deleteChecklist(item.id))} className="text-text-faint opacity-0 hover:text-state-failed group-hover:opacity-100">
              <X size={13} />
            </button>
          </li>
        ))}
      </ul>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!text.trim()) return;
          void act(wb.addChecklist(card.id, text.trim())).then(() => setText(''));
        }}
        className="flex items-center gap-2 px-1"
      >
        <Plus size={14} className="text-text-faint" />
        <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Add an item" className="h-7 flex-1 bg-transparent text-[13px] text-text outline-none placeholder:text-text-faint" />
      </form>
    </Section>
  );
}

function Attachments({ card, act }: { card: WbCardDetailDto; act: Act }) {
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const toast = useToast();
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    try {
      for (const file of Array.from(files)) {
        setProgress(0);
        const artifact = await api.artifacts.upload(file, setProgress);
        await act(wb.addAttachment(card.id, artifact.id));
      }
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setProgress(null);
    }
  };
  return (
    <Section
      title="Attachments"
      count={card.attachments.length ? String(card.attachments.length) : undefined}
      action={
        <button type="button" onClick={() => input.current?.click()} className="inline-flex items-center gap-1 text-xs text-text-dim hover:text-signal">
          <Paperclip size={13} /> {progress !== null ? `Uploading ${progress}%` : 'Attach'}
        </button>
      }
    >
      <input ref={input} type="file" multiple hidden onChange={(event) => void upload(event.target.files)} />
      <div
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          void upload(event.dataTransfer.files);
        }}
        className="grid gap-2 sm:grid-cols-2"
      >
        {card.attachments.map((attachment) => (
          <div key={attachment.id} className="group flex items-center gap-2.5 rounded-xl border border-line bg-panel p-2">
            {attachment.mimeType.startsWith('image/') ? (
              <img src={api.artifacts.contentUrl(attachment.artifactId)} alt="" className="size-10 shrink-0 rounded-lg object-cover" />
            ) : (
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-panel-raised text-text-faint">
                <Paperclip size={15} />
              </span>
            )}
            <a href={api.artifacts.contentUrl(attachment.artifactId, true)} className="min-w-0 flex-1">
              <div className="truncate text-[13px] text-text">{attachment.name}</div>
              <div className="text-[11px] text-text-faint">{formatBytes(attachment.sizeBytes)}</div>
            </a>
            <button type="button" aria-label="Remove attachment" onClick={() => void act(wb.deleteAttachment(attachment.id))} className="text-text-faint opacity-0 hover:text-state-failed group-hover:opacity-100">
              <X size={13} />
            </button>
          </div>
        ))}
        {card.attachments.length === 0 ? (
          <button type="button" onClick={() => input.current?.click()} className="rounded-xl border border-dashed border-line-bright/60 px-3 py-3 text-left text-xs text-text-faint hover:border-signal/50 sm:col-span-2">
            Drop screenshots or files here
          </button>
        ) : null}
      </div>
    </Section>
  );
}

function Relations({ card, act, onOpen }: { card: WbCardDetailDto; act: Act; onOpen: (key: string) => void }) {
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<RelationKind>('relates');
  const results = useQuery({ queryKey: ['wb', 'search', q], queryFn: () => wb.search(q), enabled: adding && q.trim().length > 1 });
  return (
    <Section
      title="Relationships"
      count={card.relations.length ? String(card.relations.length) : undefined}
      action={
        <button type="button" onClick={() => setAdding((was) => !was)} className="inline-flex items-center gap-1 text-xs text-text-dim hover:text-signal">
          <Link2 size={13} /> Link
        </button>
      }
    >
      {card.relations.map((relation) => (
        <div key={relation.id} className="group flex items-center gap-2 rounded-lg px-1 py-1 hover:bg-panel">
          <span className="w-24 shrink-0 text-[11px] text-text-faint">{RELATION_LABEL[relation.kind][relation.direction]}</span>
          <button type="button" onClick={() => onOpen(relation.card.key ?? relation.card.id)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
            <TypeGlyph type={relation.card.type} size={13} />
            <span className="tabular text-[11px] text-text-faint">{relation.card.key}</span>
            <span className="truncate text-[13px] text-text">{relation.card.title}</span>
          </button>
          <button type="button" aria-label="Remove link" onClick={() => void act(wb.deleteRelation(relation.id))} className="text-text-faint opacity-0 hover:text-state-failed group-hover:opacity-100">
            <X size={13} />
          </button>
        </div>
      ))}
      {adding ? (
        <div className="space-y-2 rounded-2xl border border-line bg-panel p-2">
          <div className="flex gap-2">
            <select value={kind} onChange={(event) => setKind(event.target.value as RelationKind)} className="h-8 rounded-xl border border-line bg-panel-raised px-2 text-xs text-text">
              {RELATION_KINDS.filter((option) => option !== 'converted_from').map((option) => (
                <option key={option} value={option}>
                  {RELATION_LABEL[option].out}
                </option>
              ))}
            </select>
            <input autoFocus value={q} onChange={(event) => setQ(event.target.value)} placeholder="Search a card by title or key" className="h-8 min-w-0 flex-1 rounded-xl border border-line bg-panel-raised px-2.5 text-[13px] text-text outline-none placeholder:text-text-faint" />
          </div>
          {(results.data?.cards ?? [])
            .filter((other) => other.id !== card.id)
            .slice(0, 6)
            .map((other: WbCardDto) => (
              <button
                key={other.id}
                type="button"
                onClick={() => void act(wb.addRelation(card.id, other.id, kind)).then(() => (setAdding(false), setQ('')))}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-panel-raised"
              >
                <TypeGlyph type={other.type} size={13} />
                <span className="tabular text-[11px] text-text-faint">{other.key ?? 'Inbox'}</span>
                <span className="truncate text-[13px] text-text">{other.title}</span>
              </button>
            ))}
        </div>
      ) : null}
    </Section>
  );
}

function Comments({ card, lab, act }: { card: WbCardDetailDto; lab: Lab; act: Act }) {
  const [body, setBody] = useState('');
  const me = lab.data?.me;
  const send = () => {
    if (!body.trim()) return;
    void act(wb.addComment(card.id, body.trim())).then(() => setBody(''));
  };
  return (
    <Section title="Comments" count={card.comments.length ? String(card.comments.length) : undefined}>
      <ul className="space-y-3">
        {card.comments.map((comment) => (
          <li key={comment.id} className="group flex gap-2.5">
            <Avatar user={lab.users.get(comment.authorId)} size={26} />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <span className="text-[13px] font-semibold text-text">{lab.users.get(comment.authorId)?.name ?? 'Someone'}</span>
                <span className="text-[11px] text-text-faint">{formatRelativeTime(comment.createdAt)}</span>
                {comment.authorId === me?.id ? (
                  <button type="button" onClick={() => void act(wb.deleteComment(comment.id))} className="ml-auto text-[11px] text-text-faint opacity-0 hover:text-state-failed group-hover:opacity-100">
                    Delete
                  </button>
                ) : null}
              </div>
              <div className="text-[13px] leading-relaxed text-text-dim">
                <Markdown>{comment.body}</Markdown>
              </div>
            </div>
          </li>
        ))}
      </ul>
      <div className="flex gap-2.5">
        <Avatar user={me} size={26} />
        <div className="min-w-0 flex-1 rounded-2xl border border-line bg-panel focus-within:border-signal/60">
          <textarea
            value={body}
            onChange={(event) => setBody(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) send();
            }}
            placeholder="Write a comment — @name mentions someone"
            className="field-sizing-content min-h-16 w-full resize-none bg-transparent px-3 py-2 text-[13px] text-text outline-none placeholder:text-text-faint"
          />
          <div className="flex items-center justify-between px-3 pb-2">
            <span className="text-[11px] text-text-faint">Ctrl + Enter to send</span>
            <button type="button" disabled={!body.trim()} onClick={send} className="h-7 rounded-full bg-signal px-3 text-xs font-semibold text-ink disabled:opacity-40">
              Comment
            </button>
          </div>
        </div>
      </div>
    </Section>
  );
}

function TimeLog({ card, act }: { card: WbCardDetailDto; act: Act }) {
  const [text, setText] = useState('');
  const spent = card.timeSpentMinutes;
  const estimate = card.estimateMinutes;
  return (
    <Prop label="Time spent">
      <div className="space-y-1.5">
        <div className="tabular flex items-baseline gap-1 text-[13px] text-text">
          <Clock size={12} className="text-text-faint" />
          {formatMinutes(spent)}
          {estimate ? <span className="text-text-faint">/ {formatMinutes(estimate)}</span> : null}
        </div>
        {estimate ? (
          <div className="h-1 overflow-hidden rounded-full bg-line">
            <div className="h-full rounded-full" style={{ width: `${Math.min(100, (spent / estimate) * 100)}%`, background: tone(spent > estimate ? 'state-cancelled' : 'signal') }} />
          </div>
        ) : null}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const minutes = parseDuration(text);
            if (!minutes) return;
            void act(wb.addTime(card.id, minutes), `Logged ${formatMinutes(minutes)}`).then(() => setText(''));
          }}
        >
          <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Log time, e.g. 45m" className="h-8 w-full rounded-xl border border-line bg-panel px-2.5 text-[13px] text-text placeholder:text-text-faint focus:border-signal/60 focus:outline-none" />
        </form>
      </div>
    </Prop>
  );
}

function ConvertBar({ card, lab, onConverted }: { card: WbCardDetailDto; lab: Lab; onConverted: (key: string) => void }) {
  const toast = useToast();
  const projects = useMemo(() => [...lab.projects.values()], [lab.projects]);
  const [projectId, setProjectId] = useState(card.projectId ?? projects[0]?.id ?? '');
  const convert = (to: 'FEATURE' | 'TASK') =>
    wb.convert(card.id, to, projectId || undefined).then(
      (created) => {
        toast.success(`Converted into ${created.key}`);
        onConverted(created.key ?? created.id);
      },
      (error: Error) => toast.error(error.message),
    );
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-2xl px-3 py-2.5" style={{ background: `color-mix(in oklab, ${tone('state-cancelled')} 10%, transparent)` }}>
      <Wand2 size={15} style={{ color: tone('state-cancelled') }} />
      <span className="text-[13px] text-text">Ready to act on it?</span>
      {!card.projectId ? (
        <select value={projectId} onChange={(event) => setProjectId(event.target.value)} className="h-7 rounded-full border border-line bg-panel px-2 text-xs text-text">
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      ) : null}
      <span className="ml-auto flex gap-1.5">
        <button type="button" onClick={() => void convert('FEATURE')} className="h-7 rounded-full border border-line bg-panel px-3 text-xs font-semibold text-text hover:border-signal/60">
          Make a feature
        </button>
        <button type="button" onClick={() => void convert('TASK')} className="h-7 rounded-full border border-line bg-panel px-3 text-xs font-semibold text-text hover:border-signal/60">
          Make a task
        </button>
      </span>
    </div>
  );
}

function Activity({ card, lab }: { card: WbCardDetailDto; lab: Lab }) {
  if (card.activity.length === 0) return null;
  return (
    <Section title="Activity">
      <ol className="relative space-y-2.5 border-l border-line pl-4">
        {card.activity.map((entry) => (
          <li key={entry.id} className="relative text-[12px] text-text-dim">
            <span className="absolute -left-[19px] top-1.5 size-1.5 rounded-full bg-line-bright" />
            <span className="font-medium text-text">{lab.users.get(entry.actorId)?.name ?? 'Someone'}</span> {(ACTIVITY_TEXT[entry.kind] ?? (() => entry.kind))(entry.data)}
            <span className="text-text-faint"> · {formatRelativeTime(entry.createdAt)}</span>
          </li>
        ))}
      </ol>
    </Section>
  );
}
