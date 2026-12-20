'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { STATUS_CATEGORIES, filterCards, type CardFilter, type StatusCategory, type WbCardDto } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { Skeleton } from '@/components/ui/skeleton';
import { Glyph, tone } from '@/components/glyph';
import { CardTile, StatusDot } from '@/components/wb/atoms';
import { FilterBar } from '@/components/wb/filter-bar';
import { todayKey, useCardParam, useWorkboard } from '@/components/wb/use-workboard';

const CATEGORY: Record<StatusCategory, { label: string; tone: string }> = {
  todo: { label: 'To do', tone: 'state-queued' },
  active: { label: 'In progress', tone: 'state-running' },
  blocked: { label: 'Blocked', tone: 'state-failed' },
  done: { label: 'Done', tone: 'state-completed' },
  cancelled: { label: 'Cancelled', tone: 'state-cancelled' },
};

/**
 * Every project on one board: columns are what a status *means* (to do, in
 * progress, blocked, done), so projects with different workflows still line
 * up. Each project's own board is one click away.
 */
export default function BoardsPage() {
  const lab = useWorkboard();
  const [, setCard] = useCardParam();
  const cards = useQuery({ queryKey: ['wb', 'cards', 'all'], queryFn: () => wb.cards() });
  const [filter, setFilter] = useState<CardFilter>({});
  const [showDone, setShowDone] = useState(false);
  const today = todayKey();
  const visible = useMemo(() => filterCards((cards.data ?? []).filter((card) => card.projectId), filter, lab.categoryOf, today), [cards.data, filter, lab.categoryOf, today]);
  if (!lab.data || cards.isPending) return <Skeleton className="h-[520px] rounded-[20px]" />;
  const columns = STATUS_CATEGORIES.filter((category) => category !== 'cancelled' && (showDone || category !== 'done'));
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        {[...lab.projects.values()].map((project) => (
          <Link key={project.id} href={`/workboard/p/${project.key}`} className="glass inline-flex h-8 items-center gap-2 rounded-full px-3 text-xs text-text hover:border-signal/50">
            <Glyph name={project.icon} size={13} style={{ color: tone(project.color) }} />
            {project.name}
            <ArrowRight size={11} className="text-text-faint" />
          </Link>
        ))}
      </div>
      <FilterBar
        filter={filter}
        onChange={setFilter}
        users={lab.data.users}
        trailing={
          <label className="flex items-center gap-1.5 text-xs text-text-dim">
            <input type="checkbox" checked={showDone} onChange={(event) => setShowDone(event.target.checked)} className="accent-[var(--color-signal)]" /> Show done
          </label>
        }
      />
      <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2">
        {columns.map((category) => {
          const list = visible.filter((card) => lab.categoryOf(card.statusId) === category);
          return (
            <section key={category} className="flex w-[300px] shrink-0 flex-col rounded-[20px] bg-panel/45">
              <header className="flex items-center gap-2 px-3 pb-2 pt-3">
                <StatusDot color={CATEGORY[category].tone} category={category} size={12} />
                <span className="text-[13px] font-semibold text-text">{CATEGORY[category].label}</span>
                <span className="tabular text-xs text-text-faint">{list.length}</span>
              </header>
              <ol className="flex flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                {list.map((card: WbCardDto) => {
                  const project = lab.projects.get(card.projectId!);
                  return (
                    <li key={card.id}>
                      <div className="mb-1 flex items-center gap-1 px-1 text-[10px] text-text-faint">
                        <span className="size-1.5 rounded-full" style={{ background: tone(project?.color ?? 'signal') }} />
                        {project?.name} · {card.statusId ? lab.statuses.get(card.statusId)?.name : ''}
                      </div>
                      <CardTile card={card} users={lab.users} labels={lab.labels} today={today} done={category === 'done'} onOpen={() => setCard(card.key ?? card.id)} />
                    </li>
                  );
                })}
                {list.length === 0 ? <li className="rounded-2xl border border-dashed border-line px-3 py-6 text-center text-[11px] text-text-faint">Nothing here</li> : null}
              </ol>
            </section>
          );
        })}
      </div>
    </div>
  );
}
