'use client';

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CARD_TYPES, CARD_TYPE_IDS, type CardType, type WbCardDto } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { Skeleton } from '@/components/ui/skeleton';
import { CalendarView } from '@/components/wb/calendar-view';
import { TypeGlyph } from '@/components/wb/atoms';
import { todayKey, useCardParam, useWorkboard } from '@/components/wb/use-workboard';

/** Every project's deadlines on one calendar, filterable by project and card type. */
export default function WorkboardCalendarPage() {
  const lab = useWorkboard();
  const [, setCard] = useCardParam();
  const cards = useQuery({ queryKey: ['wb', 'cards', 'all'], queryFn: () => wb.cards() });
  const [projects, setProjects] = useState<string[]>([]);
  const [types, setTypes] = useState<CardType[]>([]);
  const visible = useMemo(
    () => (cards.data ?? []).filter((card) => card.projectId && (!projects.length || projects.includes(card.projectId)) && (!types.length || types.includes(card.type))),
    [cards.data, projects, types],
  );
  if (!lab.data || cards.isPending) return <Skeleton className="h-[520px] rounded-[20px]" />;
  const chip = (on: boolean, onClick: () => void, children: React.ReactNode, key: string) => (
    <button key={key} type="button" onClick={onClick} aria-pressed={on} className={on ? 'inline-flex h-7 items-center gap-1.5 rounded-full bg-signal/15 px-2.5 text-xs text-text ring-1 ring-signal/50' : 'inline-flex h-7 items-center gap-1.5 rounded-full border border-line px-2.5 text-xs text-text-dim hover:text-text'}>
      {children}
    </button>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap gap-1.5">
        {[...lab.projects.values()].map((project) => chip(projects.includes(project.id), () => setProjects((list) => (list.includes(project.id) ? list.filter((id) => id !== project.id) : [...list, project.id])), project.name, project.id))}
        <span className="mx-1 w-px self-stretch bg-line" />
        {CARD_TYPE_IDS.map((type) =>
          chip(
            types.includes(type),
            () => setTypes((list) => (list.includes(type) ? list.filter((entry) => entry !== type) : [...list, type])),
            <>
              <TypeGlyph type={type} size={12} /> {CARD_TYPES[type].label}
            </>,
            type,
          ),
        )}
      </div>
      <CalendarView cards={visible} today={todayKey()} categoryOf={lab.categoryOf} onOpen={(card: WbCardDto) => setCard(card.key ?? card.id)} />
    </div>
  );
}
