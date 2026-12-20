'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { positionBetween, type WbCardDto, type WbStatusDto, type WbUser } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { useToast } from '../ui/toast';
import { CardTile, StatusDot } from './atoms';
import { useQuickCapture } from './quick-capture';
import { useWbRefresh } from './use-workboard';

/**
 * The Kanban board. Native drag and drop — no library — with a drop line that
 * shows exactly where a card will land; a drop writes one position between its
 * neighbours. The keyboard moves the focused card too: arrows to choose,
 * 1–9 to send it to that column.
 */
export function Board({
  statuses,
  cards,
  users,
  labels,
  today,
  projectId,
  onOpen,
  queryKey,
}: {
  statuses: WbStatusDto[];
  cards: WbCardDto[];
  users: Map<string, WbUser>;
  labels: Map<string, { name: string; color: string }>;
  today: string;
  projectId: string;
  onOpen: (card: WbCardDto) => void;
  queryKey: readonly unknown[];
}) {
  const capture = useQuickCapture();
  const refresh = useWbRefresh();
  const toast = useToast();
  const client = useQueryClient();
  const [dragging, setDragging] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ statusId: string; index: number } | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  // Cancelled is folded away by default: eight open columns is a lot to meet on day one.
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(statuses.filter((status) => status.category === 'cancelled').map((status) => status.id)));

  const columns = useMemo(
    () =>
      statuses.map((status) => ({
        status,
        cards: cards.filter((card) => card.statusId === status.id).sort((a, b) => a.position - b.position),
      })),
    [statuses, cards],
  );

  const move = useMutation({
    mutationFn: ({ id, statusId, position }: { id: string; statusId: string; position: number }) => wb.moveCard(id, statusId, position),
    onMutate: async ({ id, statusId, position }) => {
      await client.cancelQueries({ queryKey });
      const previous = client.getQueryData<WbCardDto[]>(queryKey);
      client.setQueryData<WbCardDto[]>(queryKey, (list) => list?.map((card) => (card.id === id ? { ...card, statusId, position } : card)));
      return { previous };
    },
    onError: (error: Error, _vars, context) => {
      if (context?.previous) client.setQueryData(queryKey, context.previous);
      toast.error(error.message);
    },
    onSettled: () => void refresh(),
  });

  const place = (cardId: string, statusId: string, index: number) => {
    const column = columns.find((entry) => entry.status.id === statusId);
    if (!column) return;
    const others = column.cards.filter((card) => card.id !== cardId);
    const before = others[index - 1]?.position;
    const after = others[index]?.position;
    move.mutate({ id: cardId, statusId, position: positionBetween(before, after) });
  };

  // Keyboard: the focused card moves with 1–9 and the arrows pick a card.
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || event.metaKey || event.ctrlKey) return;
      const current = focusedRef.current;
      const flat = columns.flatMap((column) => column.cards);
      if (/^[1-9]$/.test(event.key) && current) {
        const status = columns[Number(event.key) - 1]?.status;
        if (status) place(current, status.id, 0);
        return;
      }
      if (event.key === 'j' || event.key === 'k') {
        const index = flat.findIndex((card) => card.id === current);
        const next = flat[Math.max(0, Math.min(flat.length - 1, index + (event.key === 'j' ? 1 : -1)))];
        if (next) setFocused(next.id);
      }
      if (event.key === 'Enter' && current) {
        const card = flat.find((entry) => entry.id === current);
        if (card) onOpen(card);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [columns]);

  return (
    <div className="-mx-1 flex min-h-0 flex-1 gap-3 overflow-x-auto px-1 pb-2">
      {columns.map(({ status, cards: list }, columnIndex) => {
        const isCollapsed = collapsed.has(status.id);
        const done = status.category === 'done' || status.category === 'cancelled';
        if (isCollapsed) {
          return (
            <button
              key={status.id}
              type="button"
              onClick={() => setCollapsed((set) => new Set([...set].filter((id) => id !== status.id)))}
              className="flex w-10 shrink-0 flex-col items-center gap-2 rounded-2xl bg-panel/50 py-3 text-xs text-text-dim hover:text-text"
              title={`Show ${status.name}`}
            >
              <StatusDot color={status.color} category={status.category} />
              <span className="tabular">{list.length}</span>
              <span className="[writing-mode:vertical-rl]">{status.name}</span>
            </button>
          );
        }
        return (
          <section
            key={status.id}
            aria-label={status.name}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              const at = dropIndex(event.currentTarget, event.clientY, dragging);
              if (drop?.statusId !== status.id || drop.index !== at) setDrop({ statusId: status.id, index: at });
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node)) setDrop(null);
            }}
            onDrop={(event) => {
              event.preventDefault();
              // Worked out here, from the event: a drop can follow the first
              // dragover before React has rendered the state that dragover set.
              const id = event.dataTransfer.getData('text/plain') || dragging;
              if (id) place(id, status.id, dropIndex(event.currentTarget, event.clientY, id));
              setDragging(null);
              setDrop(null);
            }}
            className={clsx('flex w-[288px] shrink-0 flex-col rounded-[20px] bg-panel/45 transition-colors', drop?.statusId === status.id && 'bg-signal/[0.06] ring-1 ring-signal/30')}
          >
            <header className="flex items-center gap-2 px-3 pb-2 pt-3">
              <button type="button" onClick={() => setCollapsed((set) => new Set([...set, status.id]))} title="Collapse column" className="flex items-center gap-2">
                <StatusDot color={status.color} category={status.category} size={12} />
                <span className="text-[13px] font-semibold text-text">{status.name}</span>
              </button>
              <span className="tabular text-xs text-text-faint">{list.length}</span>
              <span className="tabular ml-auto text-[10px] text-text-faint opacity-60">{columnIndex < 9 ? columnIndex + 1 : ''}</span>
              <button type="button" aria-label={`Add to ${status.name}`} onClick={() => capture({ projectId, statusId: status.id })} className="flex size-6 items-center justify-center rounded-full text-text-faint hover:bg-panel hover:text-text">
                <Plus size={14} />
              </button>
            </header>
            <ol className="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
              {(() => {
                // The dragged card stays in the DOM, only dimmed: a browser
                // cancels a drag the moment its source element is removed.
                let slot = 0;
                return list.map((card) => {
                  const isDragged = card.id === dragging;
                  const index = isDragged ? -1 : slot++;
                  return (
                    <li key={card.id} data-card={card.id}>
                      {!isDragged && drop?.statusId === status.id && drop.index === index ? <DropLine /> : null}
                      <div
                        draggable
                        onDragStart={(event) => {
                          event.dataTransfer.effectAllowed = 'move';
                          event.dataTransfer.setData('text/plain', card.id);
                          setDragging(card.id);
                        }}
                        onDragEnd={() => (setDragging(null), setDrop(null))}
                        onFocus={() => setFocused(card.id)}
                        className={clsx('cursor-grab transition-opacity active:cursor-grabbing', isDragged && 'opacity-35')}
                      >
                        <CardTile card={card} users={users} labels={labels} today={today} done={done} selected={focused === card.id} onOpen={() => onOpen(card)} />
                      </div>
                    </li>
                  );
                });
              })()}
              {drop?.statusId === status.id && drop.index >= list.filter((card) => card.id !== dragging).length ? <DropLine /> : null}
              {list.length === 0 && drop?.statusId !== status.id ? (
                <li className="flex flex-1 items-center justify-center rounded-2xl border border-dashed border-line px-3 py-6 text-center text-[11px] text-text-faint">Drop a card here</li>
              ) : null}
            </ol>
          </section>
        );
      })}
    </div>
  );
}

/** Where a drop at this height lands among a column's cards, the dragged one left out. */
function dropIndex(column: HTMLElement, clientY: number, draggedId: string | null): number {
  const tiles = [...column.querySelectorAll<HTMLElement>('[data-card]')].filter((tile) => tile.dataset.card !== draggedId);
  const index = tiles.findIndex((tile) => clientY < tile.getBoundingClientRect().top + tile.offsetHeight / 2);
  return index === -1 ? tiles.length : index;
}

function DropLine() {
  return <div className="my-1 h-0.5 rounded-full bg-signal shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-signal)_20%,transparent)]" />;
}
