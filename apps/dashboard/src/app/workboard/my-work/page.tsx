'use client';

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { filterCards, sortCards, type CardFilter, type StatusCategory, type WbCardDto } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { Segmented } from '@/components/ui/segmented';
import { Skeleton } from '@/components/ui/skeleton';
import { CardLine } from '@/components/wb/atoms';
import { FilterBar } from '@/components/wb/filter-bar';
import { ListView } from '@/components/wb/list-view';
import { todayKey, useCardParam, useWorkboard } from '@/components/wb/use-workboard';

const GROUPS: { id: StatusCategory | 'overdue'; label: string }[] = [
  { id: 'overdue', label: 'Overdue' },
  { id: 'active', label: 'In progress' },
  { id: 'blocked', label: 'Blocked' },
  { id: 'todo', label: 'Up next' },
  { id: 'done', label: 'Done recently' },
];

/** Everything assigned to you, across every project, grouped by where it stands. */
export default function MyWorkPage() {
  const lab = useWorkboard();
  const [, setCard] = useCardParam();
  const cards = useQuery({ queryKey: ['wb', 'my-work'], queryFn: wb.myWork });
  const [filter, setFilter] = useState<CardFilter>({});
  const [mode, setMode] = useState<'grouped' | 'list'>('grouped');
  const today = todayKey();
  const visible = useMemo(() => filterCards(cards.data ?? [], filter, lab.categoryOf, today), [cards.data, filter, lab.categoryOf, today]);
  const open = (card: WbCardDto) => setCard(card.key ?? card.id);

  const groups = useMemo(() => {
    const result = new Map<string, WbCardDto[]>();
    for (const card of sortCards(visible, 'dueDate')) {
      const category = lab.categoryOf(card.statusId);
      if (category === 'cancelled') continue;
      const overdue = category !== 'done' && card.dueDate && card.dueDate.slice(0, 10) < today;
      const key = overdue ? 'overdue' : (category ?? 'todo');
      if (key === 'done' && card.completedAt && Date.now() - Date.parse(card.completedAt) > 7 * 86_400_000) continue;
      result.set(key, [...(result.get(key) ?? []), card]);
    }
    return result;
  }, [visible, lab, today]);

  if (!lab.data || cards.isPending) return <Skeleton className="h-96 rounded-[20px]" />;

  return (
    <div className="space-y-3">
      <FilterBar filter={filter} onChange={setFilter} users={lab.data.users} trailing={<Segmented label="Layout" size="sm" value={mode} onChange={setMode} segments={[{ id: 'grouped', label: 'Grouped' }, { id: 'list', label: 'Table' }]} />} />
      {mode === 'list' ? (
        <ListView cards={visible} projects={lab.projects} users={lab.data.users} labels={lab.labels} today={today} showProject onOpen={open} />
      ) : visible.length === 0 ? (
        <div className="panel rounded-[20px] px-6 py-14 text-center">
          <p className="text-[14px] text-text">Nothing is assigned to you.</p>
          <p className="mt-1 text-xs text-text-faint">Assign yourself a card from its detail panel, and it appears here.</p>
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {GROUPS.filter((group) => groups.get(group.id)?.length).map((group) => (
            <section key={group.id} className="panel rounded-[20px] p-3">
              <h2 className="mb-1 flex items-center gap-2 px-2 pt-1 text-[14px] font-semibold text-text">
                {group.label}
                <span className="tabular text-xs font-normal text-text-faint">{groups.get(group.id)!.length}</span>
              </h2>
              {groups.get(group.id)!.map((card) => {
                const status = card.statusId ? lab.statuses.get(card.statusId) : undefined;
                const project = card.projectId ? lab.projects.get(card.projectId) : undefined;
                return <CardLine key={card.id} card={card} today={today} statusName={project?.name} statusColor={status?.color} category={status?.category} onOpen={() => open(card)} />;
              })}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
