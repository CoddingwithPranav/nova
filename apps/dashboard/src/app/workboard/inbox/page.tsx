'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Inbox, Trash2 } from 'lucide-react';
import type { WbCardDto } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { formatRelativeTime } from '@/lib/format';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { TypeGlyph } from '@/components/wb/atoms';
import { useCardParam, useWbRefresh, useWorkboard } from '@/components/wb/use-workboard';

/**
 * The Idea Inbox: everything captured without a home. Type straight into the
 * box to add one; sort each into a project when you are ready.
 */
export default function InboxPage() {
  const lab = useWorkboard();
  const refresh = useWbRefresh();
  const toast = useToast();
  const [, setCard] = useCardParam();
  const cards = useQuery({ queryKey: ['wb', 'inbox'], queryFn: () => wb.cards({ inbox: true }) });
  const [text, setText] = useState('');
  const projects = [...lab.projects.values()];
  const act = (promise: Promise<unknown>, message: string) =>
    promise.then(
      () => (toast.success(message), refresh()),
      (error: Error) => toast.error(error.message),
    );

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!text.trim()) return;
          void act(wb.createCard({ title: text.trim(), type: 'IDEA', projectId: null }), 'Captured').then(() => setText(''));
        }}
        className="panel flex items-center gap-3 rounded-[20px] p-2 pl-4"
      >
        <Inbox size={18} className="text-signal" />
        <input data-wb-search value={text} onChange={(event) => setText(event.target.value)} placeholder="Capture an idea — just type and press Enter" className="h-10 min-w-0 flex-1 bg-transparent text-[14px] text-text outline-none placeholder:text-text-faint" />
        <button type="submit" disabled={!text.trim()} className="h-9 rounded-full bg-signal px-4 text-xs font-semibold text-ink disabled:opacity-40">
          Capture
        </button>
      </form>

      {cards.isPending ? (
        <Skeleton className="h-60 rounded-[20px]" />
      ) : (cards.data ?? []).length === 0 ? (
        <div className="px-6 py-14 text-center">
          <p className="text-[14px] text-text">Inbox zero.</p>
          <p className="mt-1 text-xs text-text-faint">Ideas you capture with C, from anywhere in the lab, wait here until you sort them.</p>
        </div>
      ) : (
        <ul className="space-y-2">
          {(cards.data ?? []).map((card: WbCardDto) => (
            <li key={card.id} className="panel group flex items-center gap-3 rounded-2xl px-3 py-2.5">
              <TypeGlyph type={card.type} boxed size={14} />
              <button type="button" onClick={() => setCard(card.id)} className="min-w-0 flex-1 text-left">
                <div className="truncate text-[14px] text-text">{card.title}</div>
                <div className="text-[11px] text-text-faint">
                  {lab.users.get(card.reporterId)?.name ?? 'Someone'} · {formatRelativeTime(card.createdAt)}
                </div>
              </button>
              <select value="" onChange={(event) => event.target.value && void act(wb.updateCard(card.id, { projectId: event.target.value }), 'Moved to the project')} aria-label="Move to project" className="h-8 max-w-40 rounded-full border border-line bg-panel px-2 text-xs text-text">
                <option value="">Move to…</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
              {card.type === 'IDEA' && projects[0] ? (
                <button type="button" onClick={() => void act(wb.convert(card.id, 'TASK', projects[0]!.id), 'Converted into a task')} title={`Make a task in ${projects[0].name}`} className="hidden h-8 items-center gap-1 rounded-full px-2 text-xs text-text-dim hover:text-signal sm:inline-flex">
                  Task <ArrowRight size={12} />
                </button>
              ) : null}
              <button type="button" aria-label="Archive" onClick={() => void act(wb.updateCard(card.id, { archived: true }), 'Archived')} className="text-text-faint opacity-0 hover:text-state-failed group-hover:opacity-100">
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
