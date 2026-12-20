'use client';

import { Suspense, use, useMemo, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Bookmark, CalendarDays, GanttChart, Kanban, List, Settings2, Star, X } from 'lucide-react';
import { filterCards, type CardFilter, type WbCardDto, type WbViewKind } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { Segmented } from '@/components/ui/segmented';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { Glyph, tone } from '@/components/glyph';
import { Board } from '@/components/wb/board';
import { CalendarView } from '@/components/wb/calendar-view';
import { FilterBar } from '@/components/wb/filter-bar';
import { ListView } from '@/components/wb/list-view';
import { ProjectSettings } from '@/components/wb/project-settings';
import { TimelineView } from '@/components/wb/timeline-view';
import { todayKey, useCardParam, useWbRefresh, useWorkboard } from '@/components/wb/use-workboard';

export default function ProjectPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = use(params);
  return (
    <Suspense fallback={null}>
      <Project projectKey={key} />
    </Suspense>
  );
}

/** One project: its board, list, calendar and timeline over the same filtered cards. */
function Project({ projectKey }: { projectKey: string }) {
  const lab = useWorkboard();
  const refresh = useWbRefresh();
  const toast = useToast();
  const [, setCard] = useCardParam();
  const project = lab.projectByKey(projectKey);
  const queryKey = useMemo(() => ['wb', 'cards', project?.id] as const, [project?.id]);
  const cards = useQuery({ queryKey, queryFn: () => wb.cards({ projectId: project!.id }), enabled: !!project });
  const timeline = useQuery({ queryKey: ['wb', 'timeline', project?.id], queryFn: () => wb.timeline(project!.id), enabled: !!project });
  const [view, setView] = useState<WbViewKind>('board');
  const [filter, setFilter] = useState<CardFilter>({});
  const [settings, setSettings] = useState(false);
  const today = todayKey();
  const visible = useMemo(() => filterCards(cards.data ?? [], filter, lab.categoryOf, today), [cards.data, filter, lab.categoryOf, today]);
  const views = (lab.data?.savedViews ?? []).filter((saved) => saved.projectId === project?.id);
  const open = (card: WbCardDto) => setCard(card.key ?? card.id);

  if (!lab.data) return <Skeleton className="h-96 rounded-[20px]" />;
  if (!project) {
    return (
      <div className="panel rounded-[20px] p-8 text-center">
        <p className="text-[13px] text-text">There is no project with the key {projectKey.toUpperCase()}.</p>
        <Link href="/workboard/projects" className="mt-2 inline-block text-xs text-signal">
          All projects
        </Link>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex size-9 items-center justify-center rounded-xl" style={{ background: `color-mix(in oklab, ${tone(project.color)} 18%, transparent)` }}>
          <Glyph name={project.icon} size={17} style={{ color: tone(project.color) }} />
        </span>
        <div className="min-w-0">
          <h2 className="truncate font-display text-[20px] font-semibold leading-tight text-text">{project.name}</h2>
          <div className="tabular text-[11px] text-text-faint">
            {project.key} · {project.counts.open} open · {project.counts.done} done
          </div>
        </div>
        <button type="button" aria-label={project.favorite ? 'Unfavorite' : 'Favorite'} onClick={() => void wb.toggleFavorite('project', project.id).then(refresh)} className="text-text-faint hover:text-text">
          <Star size={15} fill={project.favorite ? tone('state-cancelled') : 'none'} style={project.favorite ? { color: tone('state-cancelled') } : undefined} />
        </button>
        <button type="button" aria-label="Project settings" onClick={() => setSettings(true)} className="text-text-faint hover:text-text">
          <Settings2 size={15} />
        </button>
        <Segmented
          label="View"
          className="ml-auto"
          value={view}
          onChange={setView}
          segments={[
            { id: 'board', label: 'Board', icon: <Kanban size={13} /> },
            { id: 'list', label: 'List', icon: <List size={13} /> },
            { id: 'calendar', label: 'Calendar', icon: <CalendarDays size={13} /> },
            { id: 'timeline', label: 'Timeline', icon: <GanttChart size={13} /> },
          ]}
        />
      </div>

      {views.length ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Bookmark size={13} className="text-text-faint" />
          {views.map((saved) => (
            <span key={saved.id} className="group inline-flex h-7 items-center gap-1 rounded-full border border-line pl-3 pr-1.5 text-xs text-text-dim hover:border-signal/50">
              <button type="button" onClick={() => (setFilter(saved.filters), setView(saved.view))} className="hover:text-text">
                {saved.name}
              </button>
              <button type="button" aria-label={`Delete view ${saved.name}`} onClick={() => void wb.deleteView(saved.id).then(refresh)} className="text-text-faint opacity-0 hover:text-state-failed group-hover:opacity-100">
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      <FilterBar
        filter={filter}
        onChange={setFilter}
        users={lab.data.users}
        project={project}
        onSave={(name) =>
          void wb.createView({ projectId: project.id, name, view, filters: filter }).then(
            () => (toast.success(`Saved “${name}”`), refresh()),
            (error: Error) => toast.error(error.message),
          )
        }
      />

      {view === 'board' && (cards.data?.length ?? 0) < 6 ? (
        <p className="-mt-1 text-[12px] text-text-faint">Drag a card to another column as it moves along · press C to add one · click a card to open it.</p>
      ) : null}

      {cards.isPending ? (
        <div className="flex gap-3">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-80 w-72 rounded-[20px]" />
          ))}
        </div>
      ) : view === 'board' ? (
        <Board statuses={project.statuses} cards={visible} users={lab.users} labels={lab.labels} today={today} projectId={project.id} onOpen={open} queryKey={queryKey} />
      ) : view === 'list' ? (
        <ListView cards={visible} projects={lab.projects} users={lab.data.users} labels={lab.labels} today={today} onOpen={open} />
      ) : view === 'calendar' ? (
        <CalendarView cards={visible} today={today} categoryOf={lab.categoryOf} onOpen={open} projectId={project.id} />
      ) : timeline.data ? (
        <TimelineView data={{ ...timeline.data, cards: timeline.data.cards.filter((card) => visible.some((entry) => entry.id === card.id)) }} today={today} projects={lab.projects} categoryOf={lab.categoryOf} onOpen={open} />
      ) : (
        <Skeleton className="h-64 rounded-[20px]" />
      )}

      {settings ? <ProjectSettings project={project} open onClose={() => setSettings(false)} /> : null}
    </div>
  );
}
