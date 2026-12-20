'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Check, Flame, Inbox, Sparkles, Target, X } from 'lucide-react';
import type { WbCardDto } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { formatRelativeTime } from '@/lib/format';
import { Skeleton } from '@/components/ui/skeleton';
import { Glyph, tone } from '@/components/glyph';
import { CardLine, TypeGlyph } from '@/components/wb/atoms';
import { useQuickCapture } from '@/components/wb/quick-capture';
import { todayKey, useCardParam, useWbRefresh, useWorkboard } from '@/components/wb/use-workboard';

const ACTIVITY_VERB: Record<string, string> = {
  'card.created': 'created',
  'card.status': 'moved',
  'card.commented': 'commented on',
  'card.assigned': 'assigned',
  'card.updated': 'updated',
  'card.archived': 'archived',
  'card.converted': 'converted',
  'checklist.checked': 'checked an item on',
  'attachment.added': 'attached a file to',
  'time.logged': 'logged time on',
  'project.created': 'created the project',
  'milestone.done': 'completed a milestone in',
  'milestone.created': 'added a milestone to',
};

/** Workboard's Overview: what needs you, what is next, and how each project is going. */
export default function WorkboardOverview() {
  const lab = useWorkboard();
  const refresh = useWbRefresh();
  const capture = useQuickCapture();
  const [, setCard] = useCardParam();
  const overview = useQuery({ queryKey: ['wb', 'overview'], queryFn: wb.overview });
  const review = useQuery({ queryKey: ['wb', 'weekly-review'], queryFn: () => wb.weeklyReview() });
  const today = todayKey();
  const data = overview.data;
  const projects = [...lab.projects.values()];
  const open = (card: WbCardDto) => setCard(card.key ?? card.id);
  const line = (card: WbCardDto, trailing?: React.ReactNode) => {
    const status = card.statusId ? lab.statuses.get(card.statusId) : undefined;
    return (
      <CardLine
        key={card.id}
        card={card}
        today={today}
        statusName={status?.name}
        statusColor={status?.color}
        category={status?.category}
        user={card.assigneeId ? lab.users.get(card.assigneeId) : undefined}
        onOpen={() => open(card)}
        trailing={trailing}
      />
    );
  };

  if (!data || !lab.data) {
    return (
      <div className="grid gap-4 lg:grid-cols-3">
        {[0, 1, 2, 3, 4, 5].map((index) => (
          <Skeleton key={index} className="h-48 rounded-[20px]" />
        ))}
      </div>
    );
  }

  if (projects.length === 0) return <FirstRun />;

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0 space-y-4">
        <GettingStarted
          hasCards={data.recent.length > 0}
          moved={data.activity.some((entry) => entry.kind === 'card.status')}
          focused={data.focus.length > 0}
          firstProjectKey={projects[0]?.key}
          onCapture={() => capture()}
        />
        {data.focus.length ? (
        <section className="panel rounded-[20px] p-4">
          <div className="mb-2 flex items-center gap-2">
            <Target size={16} className="text-signal" />
            <h2 className="font-display text-[17px] font-semibold text-text">Daily Focus</h2>
            <span className="tabular text-xs text-text-faint">{data.focus.length}/3</span>
          </div>
          {data.focus.length ? (
            <div className="grid gap-2 md:grid-cols-3">
              {data.focus.map((card) => {
                const status = card.statusId ? lab.statuses.get(card.statusId) : undefined;
                const done = status?.category === 'done';
                return (
                  <div key={card.id} className="group relative rounded-2xl border border-line bg-panel-raised/60 p-3 transition-colors hover:border-line-bright">
                    <button type="button" onClick={() => open(card)} className="block w-full text-left">
                      <div className="flex items-center gap-1.5 text-[11px] text-text-faint">
                        <TypeGlyph type={card.type} size={12} />
                        <span className="tabular">{card.key}</span>
                        {status ? <span className="ml-auto">{status.name}</span> : null}
                      </div>
                      <div className={done ? 'mt-1 text-[14px] font-medium text-text-faint line-through' : 'mt-1 text-[14px] font-medium text-text'}>{card.title}</div>
                    </button>
                    <button type="button" aria-label="Remove from focus" onClick={() => void wb.removeFocus(card.id).then(refresh)} className="absolute right-2 top-2 text-text-faint opacity-0 hover:text-text group-hover:opacity-100">
                      <X size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}
        </section>
        ) : null}

        <div className="grid gap-4 lg:grid-cols-2 empty:hidden">
          <Panel title="Needs attention" icon={<Flame size={15} style={{ color: tone('state-failed') }} />}>
            {data.attention.map((card) => line(card))}
          </Panel>
          <Panel title="Upcoming deadlines" icon={<Glyph name="calendar-days" size={15} className="text-signal" />} more={{ href: '/workboard/calendar', label: 'Calendar' }}>
            {data.upcoming.map((card) => line(card))}
          </Panel>
          <Panel title="Important bugs" icon={<Glyph name="bug" size={15} style={{ color: tone('state-failed') }} />}>
            {data.importantBugs.map((card) => line(card))}
          </Panel>
          <Panel title="Recently created" icon={<Sparkles size={15} className="text-signal" />} empty="Nothing yet — press C to capture.">
            {data.recent.map((card) => line(card))}
          </Panel>
        </div>

        <section className="panel rounded-[20px] p-4">
          <div className="mb-3 flex items-center gap-2">
            <h2 className="font-display text-[17px] font-semibold text-text">Projects</h2>
            <Link href="/workboard/projects" className="ml-auto inline-flex items-center gap-1 text-xs text-text-dim hover:text-signal">
              All projects <ArrowRight size={12} />
            </Link>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {projects.map((project) => {
              const progress = data.progress.find((entry) => entry.projectId === project.id) ?? { done: 0, total: 0 };
              const percent = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
              return (
                <Link key={project.id} href={`/workboard/p/${project.key}`} className="group rounded-2xl border border-line p-3 transition-colors hover:border-line-bright hover:bg-panel-raised/50">
                  <div className="flex items-center gap-2">
                    <span className="flex size-7 items-center justify-center rounded-lg" style={{ background: `color-mix(in oklab, ${tone(project.color)} 18%, transparent)` }}>
                      <Glyph name={project.icon} size={14} style={{ color: tone(project.color) }} />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-text">{project.name}</span>
                    <span className="tabular text-[11px] text-text-faint">{project.key}</span>
                  </div>
                  <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-line">
                    <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${percent}%`, background: tone(project.color) }} />
                  </div>
                  <div className="tabular mt-1.5 flex justify-between text-[11px] text-text-faint">
                    <span>
                      {progress.done}/{progress.total} done
                    </span>
                    <span>
                      {project.counts.overdue ? <span style={{ color: tone('state-failed') }}>{project.counts.overdue} overdue · </span> : null}
                      {percent}%
                    </span>
                  </div>
                </Link>
              );
            })}
          </div>
        </section>
      </div>

      <div className="space-y-4">
        <Link href="/workboard/inbox" className="panel flex items-center gap-3 rounded-[20px] p-4 transition-colors hover:border-signal/40">
          <span className="flex size-10 items-center justify-center rounded-2xl bg-signal/15 text-signal">
            <Inbox size={18} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-semibold text-text">Idea Inbox</span>
            <span className="block text-xs text-text-faint">{data.inboxCount ? `${data.inboxCount} waiting to be sorted` : 'Empty — capture anything with C'}</span>
          </span>
          <button
            type="button"
            onClick={(event) => {
              event.preventDefault();
              capture();
            }}
            className="h-8 rounded-full border border-line px-3 text-xs font-semibold text-text hover:border-signal/60"
          >
            Capture
          </button>
        </Link>

        {review.data ? (
          <section className="panel rounded-[20px] p-4">
            <h2 className="font-display text-[15px] font-semibold text-text">This week</h2>
            <p className="mt-1 text-[13px] text-text-dim">{review.data.headline}</p>
            <div className="tabular mt-3 grid grid-cols-3 gap-2 text-center">
              <Stat label="Done" value={review.data.completed.length} token="state-completed" />
              <Stat label="In flight" value={review.data.unfinished.length} token="state-running" />
              <Stat label="Overdue" value={review.data.overdue.length} token="state-failed" />
            </div>
            {review.data.nextPriorities.length ? (
              <div className="mt-3 space-y-0.5">
                <div className="px-2 text-[11px] font-medium text-text-faint">Next up</div>
                {review.data.nextPriorities.slice(0, 4).map((card) => line(card))}
              </div>
            ) : null}
          </section>
        ) : null}

        {data.recentlyViewed.length ? (
          <Panel title="Recently viewed">{data.recentlyViewed.map((card) => line(card))}</Panel>
        ) : null}

        <section className="panel rounded-[20px] p-4">
          <h2 className="mb-2 font-display text-[15px] font-semibold text-text">Recent activity</h2>
          <ol className="space-y-2.5">
            {data.activity.slice(0, 14).map((entry) => (
              <li key={entry.id} className="flex gap-2 text-xs text-text-dim">
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-line-bright" />
                <span className="min-w-0">
                  <span className="font-semibold text-text">{lab.users.get(entry.actorId)?.name ?? 'Someone'}</span> {ACTIVITY_VERB[entry.kind] ?? entry.kind}{' '}
                  {entry.card ? (
                    <button type="button" onClick={() => setCard(entry.card!.key ?? entry.card!.id)} className="text-text hover:text-signal">
                      {entry.card.title}
                    </button>
                  ) : (
                    <span className="text-text">{String(entry.data['name'] ?? '')}</span>
                  )}
                  <span className="block text-[11px] text-text-faint">{formatRelativeTime(entry.createdAt)}</span>
                </span>
              </li>
            ))}
            {data.activity.length === 0 ? <li className="text-xs text-text-faint">Nothing has happened yet.</li> : null}
          </ol>
        </section>
      </div>
    </div>
  );
}

function Panel({ title, icon, empty, more, children }: { title: string; icon?: React.ReactNode; empty?: string; more?: { href: string; label: string }; children: React.ReactNode[] | React.ReactNode }) {
  const list = (Array.isArray(children) ? children : [children]).filter(Boolean);
  // An empty panel is noise on a new board: say nothing rather than "nothing here".
  if (!list.length && !empty) return null;
  return (
    <section className="panel rounded-[20px] p-3">
      <div className="mb-1 flex items-center gap-2 px-2 pt-1">
        {icon}
        <h2 className="text-[14px] font-semibold text-text">{title}</h2>
        {more ? (
          <Link href={more.href} className="ml-auto inline-flex items-center gap-1 text-[11px] text-text-faint hover:text-signal">
            {more.label} <ArrowRight size={11} />
          </Link>
        ) : null}
      </div>
      {list.length ? <div className="space-y-0.5">{list}</div> : <p className="px-2 py-4 text-xs text-text-faint">{empty}</p>}
    </section>
  );
}

/** The first steps, until they are done — then it gets out of the way for good. */
function GettingStarted({ hasCards, moved, focused, firstProjectKey, onCapture }: { hasCards: boolean; moved: boolean; focused: boolean; firstProjectKey?: string; onCapture: () => void }) {
  const steps = [
    { done: true, title: 'Create a project', body: 'Done — your board is ready.' },
    { done: hasCards, title: 'Add your first card', body: 'Press C anywhere, or the New button. Ideas can wait in the Inbox.', action: <button type="button" onClick={onCapture} className="text-signal hover:underline">Add a card</button> },
    { done: moved, title: 'Move a card along', body: 'Drag it to the next column on the board as the work progresses.', action: firstProjectKey ? <Link href={`/workboard/p/${firstProjectKey}`} className="text-signal hover:underline">Open the board</Link> : null },
    { done: focused, title: 'Pick today’s focus', body: 'Open a card and press the target — up to three a day.' },
  ];
  if (steps.every((step) => step.done)) return null;
  const doneCount = steps.filter((step) => step.done).length;
  return (
    <section className="panel rounded-[20px] p-5">
      <div className="flex items-center gap-2">
        <h2 className="font-display text-[17px] font-semibold text-text">Getting started</h2>
        <span className="tabular text-xs text-text-faint">
          {doneCount} of {steps.length}
        </span>
      </div>
      <ol className="mt-3 grid gap-2 sm:grid-cols-2">
        {steps.map((step, index) => (
          <li key={step.title} className={step.done ? 'flex gap-3 rounded-2xl px-3 py-2.5 opacity-60' : 'flex gap-3 rounded-2xl bg-panel-raised/50 px-3 py-2.5'}>
            <span className={step.done ? 'tabular mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-state-completed text-[11px] font-bold text-ink' : 'tabular mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-line-bright text-[11px] font-semibold text-text-dim'}>
              {step.done ? <Check size={12} strokeWidth={3} /> : index + 1}
            </span>
            <span className="min-w-0 text-[13px]">
              <span className={step.done ? 'block font-semibold text-text-dim line-through' : 'block font-semibold text-text'}>{step.title}</span>
              <span className="block text-text-dim">{step.body}</span>
              {!step.done && step.action ? <span className="mt-1 block text-[12px]">{step.action}</span> : null}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Stat({ label, value, token }: { label: string; value: number; token: string }) {
  return (
    <div className="rounded-xl bg-panel-raised/60 py-2">
      <div className="text-[20px] font-semibold" style={{ color: tone(token) }}>
        {value}
      </div>
      <div className="text-[11px] text-text-faint">{label}</div>
    </div>
  );
}

function FirstRun() {
  return (
    <div className="panel mx-auto mt-6 max-w-xl rounded-[24px] p-8 text-center">
      <span className="mx-auto flex size-14 items-center justify-center rounded-3xl bg-signal/15 text-signal">
        <Glyph name="kanban-square" size={26} />
      </span>
      <h2 className="mt-4 font-display text-[22px] font-semibold text-text">Start your first project</h2>
      <p className="mx-auto mt-2 max-w-md text-[13px] leading-relaxed text-text-dim">
        A project holds a board of ideas, bugs, features, tasks and research. Everyone signed in to the lab shares it. Press <kbd className="rounded bg-panel-raised px-1">C</kbd> any time to capture an idea — it waits in the Inbox.
      </p>
      <Link href="/workboard/projects?new=1" className="mt-5 inline-flex h-10 items-center gap-1.5 rounded-full bg-signal px-5 text-[13px] font-semibold text-ink">
        Create a project <ArrowRight size={14} />
      </Link>
    </div>
  );
}
