'use client';

import clsx from 'clsx';
import { CheckSquare, MessageSquare, Paperclip } from 'lucide-react';
import { CARD_TYPES, PRIORITY_LABEL, PRIORITY_TONE, SEVERITY_TONE, type CardType, type Priority, type Severity, type WbCardDto, type WbUser } from '@homelab/shared';
import { Glyph, tone, toneWash } from '../glyph';
import { formatDue, initials } from './use-workboard';

export function Avatar({ user, size = 22, className }: { user: WbUser | undefined; size?: number; className?: string }) {
  if (!user) return null;
  return (
    <span
      title={user.name}
      className={clsx('inline-flex shrink-0 items-center justify-center rounded-full bg-panel-raised font-semibold text-text-dim ring-1 ring-line-bright/60', className)}
      style={{ width: size, height: size, fontSize: Math.max(9, size * 0.42) }}
    >
      {initials(user.name)}
    </span>
  );
}

export function TypeGlyph({ type, size = 14, boxed = false }: { type: CardType; size?: number; boxed?: boolean }) {
  const spec = CARD_TYPES[type];
  if (!boxed) return <Glyph name={spec.icon} size={size} style={{ color: tone(spec.tone) }} />;
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded-lg" style={{ width: size + 12, height: size + 12, background: toneWash(spec.tone, 16) }} title={spec.label}>
      <Glyph name={spec.icon} size={size} style={{ color: tone(spec.tone) }} />
    </span>
  );
}

/** Priority as four ascending bars, filled to the level — readable without colour. */
export function PriorityIcon({ priority, size = 14 }: { priority: Priority; size?: number }) {
  const level = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 }[priority];
  if (priority === 'urgent') {
    return (
      <span title={PRIORITY_LABEL.urgent} className="inline-flex items-center justify-center rounded-[4px] font-bold text-ink" style={{ width: size, height: size, fontSize: size * 0.72, background: tone('state-failed') }}>
        !
      </span>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" role="img" aria-label={PRIORITY_LABEL[priority]}>
      <title>{PRIORITY_LABEL[priority]}</title>
      {[0, 1, 2].map((bar) => (
        <rect key={bar} x={2 + bar * 5} y={11 - bar * 4} width="3" height={3 + bar * 4} rx="1" fill={bar < level ? tone(PRIORITY_TONE[priority]) : 'var(--color-line-bright)'} />
      ))}
    </svg>
  );
}

export function StatusDot({ color, category, size = 10 }: { color: string; category?: string; size?: number }) {
  const done = category === 'done';
  const cancelled = category === 'cancelled';
  const active = category === 'active';
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden className="shrink-0">
      <circle cx="6" cy="6" r="5" fill="none" stroke={tone(color)} strokeWidth="1.6" strokeDasharray={category === 'todo' ? '2 1.6' : undefined} />
      {active ? <path d="M6 1 A5 5 0 0 1 6 11 Z" fill={tone(color)} /> : null}
      {done ? <circle cx="6" cy="6" r="5" fill={tone(color)} /> : null}
      {done ? <path d="M3.6 6.2 5.3 7.8 8.4 4.5" fill="none" stroke="var(--color-ink)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /> : null}
      {cancelled ? <path d="M4 4 8 8M8 4 4 8" stroke={tone(color)} strokeWidth="1.5" strokeLinecap="round" /> : null}
      {category === 'blocked' ? <rect x="3.5" y="5.2" width="5" height="1.6" rx=".8" fill={tone(color)} /> : null}
    </svg>
  );
}

export function LabelChip({ label }: { label: { name: string; color: string } }) {
  return (
    <span className="inline-flex h-5 items-center gap-1 rounded-full px-2 text-[11px] font-medium text-text-dim" style={{ background: toneWash(label.color, 14) }}>
      <span className="size-1.5 rounded-full" style={{ background: tone(label.color) }} />
      {label.name}
    </span>
  );
}

export function SeverityChip({ severity }: { severity: Severity }) {
  return (
    <span className="inline-flex h-5 items-center rounded-full px-2 text-[11px] font-semibold capitalize" style={{ background: toneWash(SEVERITY_TONE[severity], 16), color: tone(SEVERITY_TONE[severity]) }}>
      {severity}
    </span>
  );
}

export function DueChip({ iso, today, done }: { iso: string | null; today: string; done?: boolean }) {
  const due = formatDue(iso, today);
  if (!due) return null;
  const color = done ? 'text-faint' : due.tone === 'overdue' ? 'state-failed' : due.tone === 'today' ? 'state-cancelled' : 'text-dim';
  return (
    <span className="tabular inline-flex items-center gap-1 text-[11px] font-medium" style={{ color: tone(color) }}>
      <Glyph name="calendar-days" size={11} />
      {due.text}
    </span>
  );
}

/** A card as the board draws it: type, key, title, then the facts that need a glance. */
export function CardTile({
  card,
  users,
  labels,
  today,
  done,
  selected,
  onOpen,
}: {
  card: WbCardDto;
  users: Map<string, WbUser>;
  labels: Map<string, { name: string; color: string }>;
  today: string;
  done: boolean;
  selected?: boolean;
  onOpen: () => void;
}) {
  const checklist = card.checklist.total > 0;
  return (
    // A div, not a <button>: Firefox will not start a drag from inside a button.
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
      className={clsx(
        'group block w-full rounded-2xl border bg-panel px-3 py-2.5 text-left transition-[border-color,box-shadow,transform] duration-150',
        'hover:border-line-bright hover:shadow-[0_6px_18px_-10px_color-mix(in_oklab,var(--color-ink)_80%,transparent)]',
        selected ? 'border-signal/70' : 'border-line',
      )}
    >
      <div className="flex items-center gap-1.5 text-[11px] text-text-faint">
        <TypeGlyph type={card.type} size={13} />
        <span className="tabular font-medium">{card.key}</span>
        <span className="ml-auto flex items-center gap-1.5">
          {card.severity ? <SeverityChip severity={card.severity} /> : null}
          <PriorityIcon priority={card.priority} size={13} />
        </span>
      </div>
      <div className={clsx('mt-1 line-clamp-3 text-[13px] leading-snug', done ? 'text-text-dim line-through decoration-text-faint/60' : 'text-text')}>{card.title}</div>
      {card.labelIds.length ? (
        <div className="mt-2 flex flex-wrap gap-1">
          {card.labelIds.slice(0, 3).map((id) => {
            const label = labels.get(id);
            return label ? <LabelChip key={id} label={label} /> : null;
          })}
        </div>
      ) : null}
      {card.dueDate || checklist || card.commentCount || card.attachmentCount || card.assigneeId ? (
        <div className="mt-2 flex items-center gap-2.5 text-[11px] text-text-faint">
          <DueChip iso={card.dueDate} today={today} done={done} />
          {checklist ? (
            <span className={clsx('tabular inline-flex items-center gap-1', card.checklist.done === card.checklist.total && 'text-state-completed')}>
              <CheckSquare size={11} /> {card.checklist.done}/{card.checklist.total}
            </span>
          ) : null}
          {card.commentCount ? (
            <span className="tabular inline-flex items-center gap-1">
              <MessageSquare size={11} /> {card.commentCount}
            </span>
          ) : null}
          {card.attachmentCount ? (
            <span className="tabular inline-flex items-center gap-1">
              <Paperclip size={11} /> {card.attachmentCount}
            </span>
          ) : null}
          <span className="ml-auto">
            <Avatar user={card.assigneeId ? users.get(card.assigneeId) : undefined} size={20} />
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** A card on one line — overview lists, My Work, search results. */
export function CardLine({
  card,
  statusName,
  statusColor,
  category,
  today,
  user,
  onOpen,
  trailing,
}: {
  card: WbCardDto;
  statusName?: string;
  statusColor?: string;
  category?: string;
  today: string;
  user?: WbUser;
  onOpen: () => void;
  trailing?: React.ReactNode;
}) {
  const done = category === 'done' || category === 'cancelled';
  return (
    <div className="group flex min-w-0 items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-panel-raised/70">
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
        <TypeGlyph type={card.type} size={14} />
        {statusColor ? <StatusDot color={statusColor} category={category} /> : null}
        <span className="tabular w-16 shrink-0 truncate text-[11px] text-text-faint">{card.key ?? 'Inbox'}</span>
        <span className={clsx('min-w-0 flex-1 truncate text-[13px]', done ? 'text-text-faint line-through' : 'text-text')}>{card.title}</span>
        {statusName ? <span className="hidden shrink-0 text-[11px] text-text-faint sm:inline">{statusName}</span> : null}
        <DueChip iso={card.dueDate} today={today} done={done} />
        <PriorityIcon priority={card.priority} size={13} />
        <Avatar user={user} size={20} />
      </button>
      {trailing}
    </div>
  );
}
