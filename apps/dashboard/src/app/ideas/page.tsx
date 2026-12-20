'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArrowDown, ArrowUp, Bookmark, BookmarkCheck, Clapperboard, Copy, Film, LayoutPanelTop, Lightbulb, Loader2, Music2, Paperclip, Plus, RefreshCw, Search, Settings2, Sparkles, Star, MoreHorizontal, Trash2, X, Zap } from 'lucide-react';
import {
  CAMERA_PRESETS,
  IDEAS_STORYBOARD_TOOL_ID,
  isTerminalStatus,
  type ContentIdea,
  type IdeaMedia,
  type IdeaStatus,
  type Storyboard,
  type StoryboardShot,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useToast } from '@/components/ui/toast';
import { formatRelativeTime } from '@/lib/format';
import { TopicsDrawer } from '@/components/ideas/topics-drawer';
import { NewIdeaDialog } from '@/components/ideas/new-idea-dialog';
import { AutomateDialog } from '@/components/ideas/automate-dialog';
import { ImportReelDialog } from '@/components/ideas/import-reel-dialog';
import { useMakeVideo } from '@/components/ideas/make-video';
import { IdeasPerformanceSwitch } from '@/components/ideas-performance-switch';
import { AnchoredCard, type MenuAnchor } from '@/components/app-drawer';

const STATUSES: { id: IdeaStatus; label: string }[] = [
  { id: 'NEW', label: 'New' },
  { id: 'SAVED', label: 'Saved' },
  { id: 'DISMISSED', label: 'Dismissed' },
  { id: 'USED', label: 'Used' },
];

/**
 * The Idea studio (docs/ideas-studio.md): today's researched ideas and the
 * operator's own, per niche, with a storyboard step that plans the shots
 * before anything is generated and opens them in the editor. Reading matter
 * still — nothing here queues a render on its own (docs/growth-loop.md).
 */
export default function IdeasPage() {
  // useSearchParams needs a boundary, or the page cannot be prerendered.
  return (
    <Suspense fallback={null}>
      <IdeasStudio />
    </Suspense>
  );
}

function IdeasStudio() {
  const params = useSearchParams();
  const toast = useToast();
  const queryClient = useQueryClient();
  const topics = useQuery({ queryKey: ['ideas', 'topics'], queryFn: () => api.ideas.topics(), refetchInterval: 60_000 });
  const niches = topics.data?.section.niches ?? [];
  const [managing, setManaging] = useState(false);
  // Arriving from the Overview card: `?idea=` opens that idea, `?niche=` its niche.
  const [niche, setNiche] = useState<string | null>(params.get('niche'));
  const [status, setStatus] = useState<IdeaStatus[]>(['NEW', 'SAVED']);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(params.get('idea'));
  const [adding, setAdding] = useState(false);
  const [importingReel, setImportingReel] = useState(false);
  const [reimagining, setReimagining] = useState(false);
  const [clearing, setClearing] = useState<ClearTarget | null>(null);
  // The detail column is sticky inside the shell's scrolling <main>, below the
  // vitals bar — so it must fit *that* area, not the window, or its bottom
  // (and its own scroll) sits out of sight and can never be reached.
  const detailColumn = useRef<HTMLDivElement>(null);
  const [detailHeight, setDetailHeight] = useState<number | null>(null);
  useEffect(() => {
    const column = detailColumn.current;
    let scroller: HTMLElement | null = column?.parentElement ?? null;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!column || !scroller) return;
    const area = scroller;
    const measure = () => {
      // Only where the column is sticky (lg); below that it simply flows.
      if (window.matchMedia('(min-width: 1024px)').matches) setDetailHeight(Math.max(240, area.clientHeight - 32));
      else setDetailHeight(null);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);
  const [automating, setAutomating] = useState<{ key: string; label: string; index: number; automated: boolean } | null>(null);
  const [researchJobs, setResearchJobs] = useState<string[]>([]);

  const ideas = useQuery({
    queryKey: ['ideas', 'studio', niche, status.join(',')],
    queryFn: () => api.ideas.list({ ...(niche ? { niche } : {}), status, limit: 200 }),
    refetchInterval: researchJobs.length ? 8000 : 120_000,
  });

  // Research runs as Jobs; watch them so the list refreshes when they land.
  const research = useQuery({
    queryKey: ['ideas', 'research-jobs', researchJobs.join(',')],
    queryFn: () => Promise.all(researchJobs.map((id) => api.jobs.get(id))),
    enabled: researchJobs.length > 0,
    refetchInterval: 3000,
  });
  useEffect(() => {
    if (research.data && research.data.every((j) => isTerminalStatus(j.status))) {
      const failed = research.data.filter((j) => j.status !== 'COMPLETED');
      if (failed.length) toast.error(`Research failed: ${failed[0]!.error ?? failed[0]!.status}`);
      else toast.success('New ideas are in');
      setResearchJobs([]);
      void queryClient.invalidateQueries({ queryKey: ['ideas'] });
    }
  }, [research.data, queryClient, toast]);

  const researchOne = async (key: string) => {
    try {
      const result = await api.ideas.research(key);
      setResearchJobs((jobs) => [...jobs, ...result.jobs.map((j) => j.jobId)]);
      toast.info('Researching…');
    } catch (error) {
      toast.error((error as Error).message);
    }
  };

  const researchNow = useMutation({
    mutationFn: () => api.ideas.research(niche ?? undefined),
    onSuccess: (result) => {
      setResearchJobs(result.jobs.map((j) => j.jobId));
      toast.info(`Researching ${result.jobs.length} niche${result.jobs.length === 1 ? '' : 's'}…`);
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const all = ideas.data?.ideas ?? [];
    return q ? all.filter((i) => `${i.title} ${i.hook} ${i.story}`.toLowerCase().includes(q)) : all;
  }, [ideas.data, search]);
  const selected = rows.find((i) => i.id === selectedId) ?? ideas.data?.ideas.find((i) => i.id === selectedId) ?? null;

  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of ideas.data?.counts ?? []) if (status.includes(c.status)) map.set(c.nicheKey, (map.get(c.nicheKey) ?? 0) + c.count);
    return map;
  }, [ideas.data, status]);
  const latest = ideas.data?.latest.find((l) => (niche ? l.nicheKey === niche : true));
  // Every status, not only the ones shown — what a clear would delete.
  const countOf = (key: string) => (ideas.data?.counts ?? []).filter((c) => c.nicheKey === key).reduce((sum, c) => sum + c.count, 0);
  const allCount = (ideas.data?.counts ?? []).reduce((sum, c) => sum + c.count, 0);
  const labelOf = (key: string) => niches.find((n) => n.key === key)?.label ?? key;
  const automatedOf = (key: string) => Boolean(niches.find((n) => n.key === key)?.automationWorkflowId);
  const topicMenu = (key: string, archived: boolean): MenuItem[] => [
    ...(archived
      ? []
      : [
          {
            label: automatedOf(key) ? 'Automated — open / stop' : 'Automate it — a video a day',
            icon: Zap,
            run: () => setAutomating({ key, label: labelOf(key), index: niches.findIndex((n) => n.key === key), automated: automatedOf(key) }),
          },
          { label: 'Clear its ideas', run: () => setClearing({ key, label: labelOf(key), count: countOf(key), deleteTopic: false }) },
        ]),
    { label: archived ? 'Delete it and its ideas' : 'Delete topic and its ideas', danger: true, run: () => setClearing({ key, label: labelOf(key), count: countOf(key), deleteTopic: true }) },
  ];

  return (
    <div>
      <PageHeader eyebrow="Create" title="Ideas">
        <IdeasPerformanceSwitch active="ideas" />
        <Button icon={researchJobs.length ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />} disabled={researchNow.isPending || researchJobs.length > 0 || niches.length === 0} onClick={() => researchNow.mutate()}>
          {researchJobs.length ? 'Researching…' : niche ? 'Research topic' : 'Research all'}
        </Button>
        <Button icon={<Sparkles className="size-4" />} onClick={() => setImportingReel(true)}>
          From a Reel
        </Button>
        <Button variant="primary" icon={<Plus className="size-4" strokeWidth={2.25} />} onClick={() => setAdding(true)} disabled={niches.length === 0}>
          New idea
        </Button>
        <MoreMenu
          items={[
            { label: 'Manage topics', icon: Settings2, run: () => setManaging(true) },
            ...(niche && niches.find((n) => n.key === niche)?.automationWorkflowId
              ? [{ label: "Change this channel's idea from a Reel", icon: Sparkles, run: () => setReimagining(true) }]
              : []),
            ...(allCount
              ? [
                  {
                    label: niche ? `Clear ${labelOf(niche)}'s ideas` : 'Clear every idea',
                    icon: Trash2,
                    danger: true,
                    run: () =>
                      setClearing(niche ? { key: niche, label: labelOf(niche), count: countOf(niche), deleteTopic: false } : { key: null, label: 'All topics', count: allCount, deleteTopic: false }),
                  },
                ]
              : []),
          ]}
        />
      </PageHeader>

      {niches.length === 0 && topics.data ? (
        <EmptyState
          icon={<Lightbulb className="h-6 w-6" />}
          message="No research topics yet. Add anything you want ideas about — the lab researches each on its own schedule."
          action={
            <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setManaging(true)}>
              Add your first topic
            </Button>
          }
        />
      ) : null}

      <div className="panel mb-4 space-y-3 p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <NicheTab active={niche === null} onClick={() => setNiche(null)} label="All topics" count={[...counts.values()].reduce((a, b) => a + b, 0)} />
          {niches.map((n) => (
            <NicheTab key={n.key} tone={toneOf(n.key)} active={niche === n.key} onClick={() => setNiche(n.key)} label={n.label} count={counts.get(n.key) ?? 0} automated={Boolean(n.automationWorkflowId)} menu={topicMenu(n.key, false)} hint={nextLabel(n.cadence, topics.data?.topics.find((t) => t.key === n.key)?.nextDueAt ?? null, n.enabled && (topics.data?.section.enabled ?? true))} />
          ))}
          {topics.data?.archived.map((a) => (
            <NicheTab key={a.key} active={niche === a.key} onClick={() => setNiche(a.key)} label={`${a.key} · archived`} count={a.count} hint="A deleted topic's ideas" menu={topicMenu(a.key, true)} />
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-line-bright/25 pt-3">
          <label className="glass flex h-10 min-w-[200px] flex-1 items-center gap-2.5 rounded-xl px-4 focus-within:border-signal sm:max-w-sm">
            <Search className="size-4 shrink-0 text-text-faint" aria-hidden />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search ideas" aria-label="Search ideas" className="min-w-0 flex-1 bg-transparent text-sm text-text outline-none placeholder:text-text-faint" />
          </label>
          <div role="group" aria-label="Show ideas that are" className="glass flex h-10 items-center gap-0.5 rounded-full p-1">
            {STATUSES.map((s) => {
              const on = status.includes(s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setStatus(on ? (status.length > 1 ? status.filter((x) => x !== s.id) : status) : [...status, s.id])}
                  aria-pressed={on}
                  className={clsx(
                    'h-8 rounded-full border px-3.5 text-[13px] font-semibold transition-colors',
                    on ? 'border-line-bright/70 bg-panel-raised text-text shadow-[0_1px_3px_rgb(0_0_0/0.25)]' : 'border-transparent text-text-dim hover:text-text',
                  )}
                >
                  {s.label}
                </button>
              );
            })}
          </div>
          <div className="flex-1" />
          <span className="tabular text-xs text-text-faint">
            {rows.length} idea{rows.length === 1 ? '' : 's'}
            {latest ? ` · last researched ${formatRelativeTime(latest.at)}` : ''}
          </span>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="space-y-2">
          {ideas.isLoading
            ? [0, 1, 2, 3].map((i) => (
                <div key={i} className="panel flex animate-pulse gap-3 p-3">
                  <div className="size-[72px] rounded-[16px] bg-line" />
                  <div className="flex-1 space-y-2">
                    <div className="h-3 w-2/3 rounded-lg bg-line" />
                    <div className="h-2.5 w-full rounded-full bg-line" />
                    <div className="h-2.5 w-1/2 rounded-full bg-line" />
                  </div>
                </div>
              ))
            : null}
          {!ideas.isLoading && rows.length === 0 ? (
            <div className="panel flex flex-col items-center gap-3 p-8 text-center">
              <span className="grid size-12 place-items-center rounded-[16px] border border-line-bright/50 bg-panel-raised/70 text-text-dim"><Lightbulb className="size-5" strokeWidth={1.75} /></span>
              <p className="text-sm text-text-dim">{search ? `No idea matches “${search}”.` : 'Nothing here yet — research a topic, or write one yourself.'}</p>
              <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAdding(true)} disabled={niches.length === 0}>
                New idea
              </Button>
            </div>
          ) : null}
          {rows.map((idea) => (
            <IdeaRow key={idea.id} idea={idea} selected={idea.id === selectedId} onSelect={() => setSelectedId(idea.id)} nicheLabel={niches.find((n) => n.key === idea.nicheKey)?.label ?? idea.nicheKey} />
          ))}
        </div>
        {/* Sticky beside the list, so it needs its own scroll: a storyboard is taller than the window. */}
        <div ref={detailColumn} style={detailHeight ? { maxHeight: detailHeight } : undefined} className="lg:sticky lg:top-4 lg:max-h-[calc(100dvh-8rem)] lg:self-start lg:overflow-y-auto lg:overscroll-contain">{selected ? <IdeaDetail key={selected.id} idea={selected} /> : <div className="panel flex flex-col items-center px-8 py-14 text-center"><span className="grid size-14 place-items-center rounded-[18px] border border-signal/25 bg-signal/12 text-signal"><Sparkles className="size-6" strokeWidth={1.75} /></span><h2 className="font-display mt-4 text-lg font-semibold text-text">Pick an idea</h2><p className="mt-1 max-w-xs text-[13px] text-text-dim">Read it, plan its scenes, and make it into a video in the editor.</p></div>}</div>
      </div>

      <TopicsDrawer open={managing} onClose={() => setManaging(false)} view={topics.data} onResearch={(key) => void researchOne(key)} />
      <AutomateDialog topic={automating} onClose={() => setAutomating(null)} />
      <ClearIdeasDialog
        target={clearing}
        onClose={() => setClearing(null)}
        onDone={(target) => {
          if (target.deleteTopic || target.key === null || niche === target.key) setSelectedId(null);
          if (target.deleteTopic && niche === target.key) setNiche(null);
        }}
      />
      <NewIdeaDialog open={adding} onClose={() => setAdding(false)} niches={niches.map((n) => ({ key: n.key, label: n.label }))} defaultNiche={niche ?? niches[0]?.key ?? ''} onCreated={(idea) => setSelectedId(idea.id)} />
      <ImportReelDialog
        replace
        open={reimagining}
        onClose={() => setReimagining(false)}
        nicheKey={niche ?? undefined}
        nicheLabel={niche ? (niches.find((n) => n.key === niche)?.label ?? niche) : undefined}
        current={null}
      />
      <ImportReelDialog
        open={importingReel}
        onClose={() => {
          setImportingReel(false);
          void queryClient.invalidateQueries({ queryKey: ['ideas'] });
        }}
        nicheKey={niche ?? undefined}
        nicheLabel={niche ? (niches.find((n) => n.key === niche)?.label ?? niche) : undefined}
        current={niche ? rows[0] ?? null : null}
      />
    </div>
  );
}


/** "next 06:00", "manual", "paused" — when a topic runs again, for its chip. */
function nextLabel(cadence: string, nextDueAt: string | null, on: boolean): string {
  if (!on) return 'Paused';
  if (cadence === 'manual') return 'Only when you ask';
  if (!nextDueAt) return '';
  const at = new Date(nextDueAt);
  const soon = at.getTime() - Date.now() < 60_000;
  return soon ? 'Researching soon' : `Next ${at.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`;
}

/** Topic colours come from the theme's category tokens, so every theme draws them. */
const TONES = [
  { text: 'text-category-ai', bg: 'bg-category-ai/15', border: 'border-category-ai/40' },
  { text: 'text-category-media', bg: 'bg-category-media/15', border: 'border-category-media/40' },
  { text: 'text-category-generation', bg: 'bg-category-generation/15', border: 'border-category-generation/40' },
  { text: 'text-category-publishing', bg: 'bg-category-publishing/15', border: 'border-category-publishing/40' },
  { text: 'text-category-network', bg: 'bg-category-network/15', border: 'border-category-network/40' },
  { text: 'text-category-document', bg: 'bg-category-document/15', border: 'border-category-document/40' },
  { text: 'text-category-browser', bg: 'bg-category-browser/15', border: 'border-category-browser/40' },
] as const;
type Tone = (typeof TONES)[number];

function toneOf(key: string): Tone {
  let h = 0;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return TONES[h % TONES.length]!;
}

interface MenuItem {
  label: string;
  run: () => void;
  danger?: boolean;
  icon?: typeof Trash2;
}

function NicheTab({ active, onClick, label, count, hint, tone, menu, automated }: { active: boolean; onClick: () => void; label: string; count: number; hint?: string; tone?: Tone; menu?: MenuItem[]; automated?: boolean }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [open]);
  return (
    <div
      ref={box}
      className={clsx(
        'group/tab relative flex h-9 shrink-0 items-center rounded-full border transition-[background-color,border-color,color] duration-150',
        active ? 'border-line-bright/70 bg-panel-raised text-text shadow-[0_1px_3px_rgb(0_0_0/0.25)]' : 'border-line-bright/30 bg-panel/40 text-text-dim hover:border-line-bright/60 hover:text-text',
      )}
    >
      <button type="button" title={hint} aria-pressed={active} onClick={onClick} className={clsx('flex h-full items-center gap-2 pl-3.5 text-[13px] font-semibold', menu?.length ? 'pr-1' : 'pr-3.5')}>
        {tone ? <span className={clsx('size-2.5 rounded-full border', tone.bg, tone.border)} /> : null}
        {automated ? <Zap className="size-3.5 text-signal" aria-label="Automated — a video a day" /> : null}
        {label}
        <span className={clsx('tabular text-xs font-medium', active ? 'text-signal' : 'text-text-faint')}>{count}</span>
      </button>
      {menu?.length ? (
        <button type="button" title="More" aria-label={`${label}: more`} onClick={() => setOpen((v) => !v)} className="mr-1 grid size-7 shrink-0 place-items-center rounded-full text-text-faint opacity-60 transition-opacity hover:bg-ink/60 hover:text-text group-hover/tab:opacity-100 pointer-coarse:opacity-100">
          <MoreHorizontal className="size-4" />
        </button>
      ) : null}
      {open && menu ? (
        <div className="absolute top-full left-0 z-30 mt-2 min-w-56 overflow-hidden rounded-[18px] border border-line-bright/60 bg-ink p-1.5 shadow-[0_18px_48px_-12px_rgb(0_0_0/0.55)]">
          {menu.map((m) => (
            <button
              key={m.label}
              type="button"
              onClick={() => {
                setOpen(false);
                m.run();
              }}
              className={clsx('flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] transition-colors hover:bg-panel-raised/70', m.danger ? 'text-state-failed' : 'text-text')}
            >
              {m.icon ? <m.icon className="size-4" /> : <Trash2 className="size-4" />} {m.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The header's overflow: what is used now and then, in a card like the apps menu. */
function MoreMenu({ items }: { items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useRef<HTMLButtonElement>(null);
  const anchor = useMemo<MenuAnchor>(() => ({ ref, align: 'end' }), []);
  return (
    <>
      <button
        ref={ref}
        type="button"
        onClick={() => setOpen((was) => !was)}
        aria-expanded={open}
        aria-label="More"
        title="More"
        className="glass grid size-9 shrink-0 place-items-center rounded-full text-text-dim transition-colors hover:text-text pointer-coarse:size-11"
      >
        <MoreHorizontal className="size-4" />
      </button>
      <AnchoredCard open={open} onClose={close} anchor={anchor} label="More" className="w-[min(18rem,calc(100vw-1.5rem))] p-1.5">
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            onClick={() => {
              setOpen(false);
              item.run();
            }}
            className={clsx('flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-[13px] transition-colors hover:bg-panel-raised/70', item.danger ? 'text-state-failed' : 'text-text')}
          >
            {item.icon ? <item.icon className="size-4 shrink-0" /> : null}
            {item.label}
          </button>
        ))}
      </AnchoredCard>
    </>
  );
}

interface ClearTarget {
  /** null: every topic. */
  key: string | null;
  label: string;
  count: number;
  /** Also take the topic off the list. */
  deleteTopic: boolean;
}

/**
 * The one confirmation for every clear (docs/ideas-studio.md, Clearing):
 * all ideas, one topic's, or a topic with its ideas. Typed, because it
 * cannot be undone — and a cleared title is one research may suggest again.
 */
function ClearIdeasDialog({ target, onClose, onDone }: { target: ClearTarget | null; onClose: () => void; onDone: (target: ClearTarget) => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [typed, setTyped] = useState('');
  useEffect(() => setTyped(''), [target]);
  const run = useMutation({
    mutationFn: async (t: ClearTarget) => (t.deleteTopic && t.key ? (await api.ideas.deleteTopic(t.key)).deleted : (await api.ideas.clear(t.key ?? undefined)).deleted),
    onSuccess: (deleted, t) => {
      void queryClient.invalidateQueries({ queryKey: ['ideas'] });
      toast.success(`${t.deleteTopic ? `“${t.label}” deleted with` : 'Cleared'} ${deleted} idea${deleted === 1 ? '' : 's'}`);
      onDone(t);
      onClose();
    },
    onError: (error: Error) => toast.error(error.message),
  });
  if (!target) return null;
  const what = target.deleteTopic ? `Delete “${target.label}” and its ideas?` : target.key ? `Clear the ideas in “${target.label}”?` : 'Clear every idea?';
  return (
    <Modal open onClose={onClose} size="sm" title={what} subtitle="This cannot be undone.">
      <form
        className="space-y-3 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed === 'DELETE') run.mutate(target);
        }}
      >
        <ul className="list-disc space-y-1 pl-4 text-xs text-text-dim">
          <li>
            <b className="text-text">{target.count}</b> idea{target.count === 1 ? '' : 's'} {target.key ? `in “${target.label}”` : 'across every topic'} — new, saved, dismissed and examples — are deleted.
          </li>
          <li>{target.deleteTopic ? 'The topic leaves your list and stops being researched.' : target.key ? 'The topic stays, and keeps researching on its schedule.' : 'Your topics stay, and keep researching on their schedules.'}</li>
          <li>Research may suggest titles you dismissed before — the dismissed ones are what stopped repeats.</li>
          <li>Videos already made from an idea keep their editor projects; attached files stay in Files.</li>
        </ul>
        <label className="block space-y-1">
          <span className="eyebrow">Type DELETE to confirm</span>
          <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-xs text-text outline-none focus:border-state-failed" />
        </label>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" type="submit" disabled={typed !== 'DELETE' || run.isPending}>
            {run.isPending ? 'Deleting…' : target.deleteTopic ? 'Delete topic and ideas' : 'Clear ideas'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** A picture for an idea: its first attached picture or clip, else a tinted mark. */
function IdeaThumb({ idea, className }: { idea: ContentIdea; className?: string }) {
  const visual = idea.media.find((m) => m.kind === 'IMAGE' || m.kind === 'VIDEO');
  const tone = toneOf(idea.nicheKey);
  if (visual) {
    const src = visual.kind === 'IMAGE' ? api.artifacts.contentUrl(visual.artifactId) : api.artifacts.posterUrl(visual.artifactId);
    return (
      <div className={clsx('relative shrink-0 overflow-hidden rounded-2xl bg-ink', className)}>
        <img src={src} alt="" loading="lazy" className="h-full w-full object-cover" />
        {visual.kind === 'VIDEO' ? <Film className="absolute right-1 bottom-1 h-3 w-3 text-text drop-shadow" /> : null}
      </div>
    );
  }
  return (
    <div className={clsx('flex shrink-0 items-center justify-center rounded-2xl border', tone.bg, tone.border, className)}>
      {idea.storyboard ? <LayoutPanelTop className={clsx('h-5 w-5', tone.text)} /> : <Lightbulb className={clsx('h-5 w-5', tone.text)} />}
    </div>
  );
}

function IdeaRow({ idea, selected, onSelect, nicheLabel }: { idea: ContentIdea; selected: boolean; onSelect: () => void; nicheLabel: string }) {
  const { making, make, dialog } = useMakeVideo(idea);
  const toast = useToast();
  const queryClient = useQueryClient();
  const setStatus = useMutation({
    mutationFn: (status: IdeaStatus) => api.ideas.setStatus(idea.id, status),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['ideas'] }),
    onError: (error: Error) => toast.error(error.message),
  });
  const tone = toneOf(idea.nicheKey);
  const blurb = idea.hook || idea.videoPrompt || idea.story;
  const stop = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && onSelect()}
      className={clsx(
        'panel group flex w-full cursor-pointer gap-3.5 p-3.5 text-left transition-[border-color,background-color,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal',
        selected ? 'border-signal bg-signal/6 shadow-[0_0_0_1px_var(--color-signal)]' : 'hover:-translate-y-0.5 hover:border-signal/45',
        idea.status === 'DISMISSED' && 'opacity-55',
      )}
    >
      <IdeaThumb idea={idea} className="size-[72px] rounded-[16px]" />
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1 text-[15px] font-semibold leading-snug text-text">{idea.title}</div>
          <div className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100 pointer-coarse:opacity-100">
            <button type="button" title={idea.status === 'SAVED' ? 'Saved — click to unsave' : 'Save'} onClick={stop(() => setStatus.mutate(idea.status === 'SAVED' ? 'NEW' : 'SAVED'))} className={clsx('grid size-8 shrink-0 place-items-center rounded-full transition-colors hover:bg-panel-raised/70', idea.status === 'SAVED' ? 'text-signal' : 'text-text-faint hover:text-text')}>
              {idea.status === 'SAVED' ? <BookmarkCheck className="size-4" /> : <Bookmark className="size-4" />}
            </button>
            {idea.status !== 'DISMISSED' ? (
              <button type="button" title="Dismiss" onClick={stop(() => setStatus.mutate('DISMISSED'))} className="grid size-8 shrink-0 place-items-center rounded-full text-text-faint transition-colors hover:bg-panel-raised/70 hover:text-text">
                <X className="size-4" />
              </button>
            ) : null}
          </div>
        </div>
        {blurb ? <p className="mt-1 line-clamp-2 text-[13px] leading-[1.35rem] text-text-dim">{blurb}</p> : null}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <span className={clsx('rounded-full border px-2.5 py-0.5 text-[11px] font-medium', tone.bg, tone.border, tone.text)}>{nicheLabel}</span>
          {idea.storyboard ? <Chip icon={LayoutPanelTop}>{idea.storyboard.shots.length} scenes</Chip> : null}
          {idea.media.length ? <Chip icon={Paperclip}>{idea.media.length}</Chip> : null}
          {idea.example ? <Chip icon={Star}>Example</Chip> : null}
          <span className="text-[11px] text-text-faint">{formatRelativeTime(idea.createdAt)}</span>
          <div className="flex-1" />
          <button
            type="button"
            disabled={!!making}
            onClick={stop(() => void make())}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-signal/40 bg-signal/12 px-3 text-xs font-semibold text-signal transition-colors hover:bg-signal/22 disabled:opacity-60"
          >
            {making ? <Loader2 className="size-3.5 animate-spin" /> : <Clapperboard className="size-3.5" />}
            {making ?? 'Make a video'}
          </button>
        </div>
      </div>
      {dialog}
    </div>
  );
}

function Chip({ icon: Icon, children }: { icon: typeof Film; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1 rounded-full border border-line-bright/30 bg-panel-raised/60 px-2.5 py-0.5 text-[11px] text-text-dim">
      <Icon className="size-3" /> {children}
    </span>
  );
}

/** What the operator attached: pictures and clips in a strip, sounds as players. */
function MediaGallery({ media }: { media: IdeaMedia[] }) {
  if (!media.length) return null;
  return (
    <div className="space-y-2">
      <span className="eyebrow">Media</span>
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
        {media
          .filter((m) => m.kind !== 'AUDIO')
          .map((m) => (
            <a key={m.artifactId} href={api.artifacts.contentUrl(m.artifactId)} target="_blank" rel="noreferrer" title={m.filename} className="group relative aspect-square overflow-hidden rounded-lg border border-line-bright/50 bg-ink">
              {m.kind === 'IMAGE' ? <img src={api.artifacts.contentUrl(m.artifactId)} alt={m.filename} loading="lazy" className="h-full w-full object-cover transition-transform group-hover:scale-105" /> : <video src={api.artifacts.contentUrl(m.artifactId)} muted playsInline preload="metadata" className="h-full w-full object-cover" onMouseEnter={(e) => void e.currentTarget.play().catch(() => undefined)} onMouseLeave={(e) => e.currentTarget.pause()} />}
              {m.kind === 'VIDEO' ? <Film className="absolute right-1 bottom-1 h-3.5 w-3.5 text-text drop-shadow" /> : null}
            </a>
          ))}
      </div>
      {media
        .filter((m) => m.kind === 'AUDIO')
        .map((m) => (
          <div key={m.artifactId} className="flex items-center gap-2 rounded-2xl border border-line-bright/50 bg-ink p-2">
            <Music2 className="h-3.5 w-3.5 shrink-0 text-text-faint" />
            <span className="min-w-0 flex-1 truncate text-[10px] text-text-dim">{m.filename}</span>
            <audio src={api.artifacts.contentUrl(m.artifactId)} controls preload="none" className="h-7 max-w-[55%]" />
          </div>
        ))}
    </div>
  );
}

function IdeaDetail({ idea }: { idea: ContentIdea }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['ideas'] });
  const setStatus = useMutation({
    mutationFn: (status: IdeaStatus) => api.ideas.setStatus(idea.id, status),
    onSuccess: refresh,
    onError: (error: Error) => toast.error(error.message),
  });
  const { making, make: makeVideo, dialog } = useMakeVideo(idea);
  const setExample = useMutation({
    mutationFn: (example: boolean) => api.ideas.setExample(idea.id, example),
    onSuccess: (next) => {
      void refresh();
      toast.success(next.example ? 'Research will follow this example' : 'No longer an example');
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <div className="panel overflow-hidden">
      <div className="space-y-4 border-b border-line p-4">
        <div className="flex items-start gap-3">
          <IdeaThumb idea={idea} className="h-12 w-12" />
          <div className="min-w-0 flex-1">
            <span className={clsx('inline-block rounded-full border px-2 py-0.5 text-[10px]', toneOf(idea.nicheKey).bg, toneOf(idea.nicheKey).border, toneOf(idea.nicheKey).text)}>{idea.nicheKey}</span>
            <h2 className="mt-1 font-display text-lg font-bold leading-snug text-text">{idea.title}</h2>
          </div>
          {idea.status === 'SAVED' ? (
            <Button size="sm" icon={<BookmarkCheck className="h-3 w-3" />} onClick={() => setStatus.mutate('NEW')}>
              Saved
            </Button>
          ) : (
            <Button size="sm" icon={<Bookmark className="h-3 w-3" />} onClick={() => setStatus.mutate('SAVED')}>
              Save
            </Button>
          )}
          {idea.status !== 'DISMISSED' ? (
            <Button size="sm" variant="ghost" icon={<X className="h-3 w-3" />} onClick={() => setStatus.mutate('DISMISSED')}>
              Dismiss
            </Button>
          ) : null}
        </div>
        {idea.own ? (
          <label className={clsx('flex items-start gap-2 rounded-2xl border p-2.5', idea.example ? 'border-signal-dim bg-signal/5' : 'border-line bg-ink')}>
            <input type="checkbox" checked={idea.example} disabled={setExample.isPending} onChange={(e) => setExample.mutate(e.target.checked)} className="mt-0.5 accent-[var(--color-signal)]" />
            <span className="text-xs text-text-dim">
              <b className="text-text">Example for this topic's research</b> — new ideas follow its kind, tone and format, never repeating it.
            </span>
          </label>
        ) : null}
        <MediaGallery media={idea.media} />
        {idea.hook || idea.story || idea.payoff || idea.loop ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Hook" value={idea.hook} />
            <Field label="Payoff" value={idea.payoff} />
            <div className="sm:col-span-2">
              <Field label="Story" value={idea.story} />
            </div>
            <Field label="Loop" value={idea.loop} />
          </div>
        ) : null}
        {idea.videoPrompt ? (
          <div>
            <div className="flex items-center justify-between">
              <span className="eyebrow">{idea.media.length || !idea.hook ? 'Prompt' : 'Video prompt'}</span>
              <button type="button" title="Copy" className="text-text-faint hover:text-signal" onClick={() => void navigator.clipboard.writeText(idea.videoPrompt).then(() => toast.success('Copied'))}>
                <Copy className="h-3 w-3" />
              </button>
            </div>
            <p className="mt-1 whitespace-pre-wrap rounded-lg border border-line-bright/50 bg-ink p-3 text-xs leading-relaxed text-text-dim">{idea.videoPrompt}</p>
          </div>
        ) : null}
      </div>
      <StoryboardEditor idea={idea} onSaved={refresh} />
      <div className="sticky bottom-0 flex items-center justify-end gap-2 border-t border-line bg-panel p-4">
        <span className="mr-auto text-[10px] text-text-faint">{idea.storyboard ? `${idea.storyboard.shots.length} scenes planned` : 'The scenes are planned for you, then generated one by one in the editor.'}</span>
        {idea.storyboard ? (
          <Button size="sm" variant="ghost" disabled={!!making} onClick={() => void makeVideo(true)} title="A new project from the storyboard, beside any you started">
            New version
          </Button>
        ) : null}
        <Button variant="primary" icon={making ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Clapperboard className="h-3.5 w-3.5" />} disabled={!!making} onClick={() => void makeVideo()}>
          {making ?? 'Make a video'}
        </Button>
      </div>
      {dialog}
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  if (!value) return null;
  return (
    <div>
      <span className="eyebrow">{label}</span>
      <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-text-dim">{value}</p>
    </div>
  );
}

/**
 * Plan the shots (an `ideas.storyboard` Job the API then files on the idea),
 * then edit them by hand: prompt, camera, length, caption, voice line, order.
 */
function StoryboardEditor({ idea, onSaved }: { idea: ContentIdea; onSaved: () => void }) {
  const toast = useToast();
  const [draft, setDraft] = useState<Storyboard | null>(idea.storyboard);
  const [shots, setShots] = useState(5);
  const [seconds, setSeconds] = useState(30);
  const [aspect, setAspect] = useState<Storyboard['aspect']>(idea.storyboard?.aspect ?? '9:16');
  const [style, setStyle] = useState(idea.storyboard?.style ?? '');
  const [jobId, setJobId] = useState<string | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(idea.storyboard);

  const job = useQuery({
    queryKey: ['jobs', jobId],
    queryFn: () => api.jobs.get(jobId!),
    enabled: !!jobId,
    refetchInterval: (q) => (q.state.data && isTerminalStatus(q.state.data.status) ? false : 2000),
  });
  useEffect(() => {
    const data = job.data;
    if (!data || !isTerminalStatus(data.status)) return;
    setJobId(null);
    if (data.status !== 'COMPLETED') {
      toast.error(data.error ?? 'The storyboard could not be planned');
      return;
    }
    void api.ideas
      .saveStoryboard(idea.id, { jobId: data.id })
      .then((saved) => {
        setDraft(saved.storyboard);
        onSaved();
      })
      .catch((error: Error) => toast.error(error.message));
  }, [job.data, idea.id, onSaved, toast]);

  const plan = useMutation({
    mutationFn: () =>
      api.jobs.create(IDEAS_STORYBOARD_TOOL_ID, {
        title: idea.title,
        ...(idea.hook ? { hook: idea.hook } : {}),
        ...(idea.story || idea.videoPrompt ? { story: [idea.story, idea.videoPrompt].filter(Boolean).join('\n\n') } : {}),
        shots,
        totalSeconds: seconds,
        aspect,
        ...(style.trim() ? { style: style.trim() } : {}),
      }),
    onSuccess: (created) => setJobId(created.id),
    onError: (error: Error) => toast.error(error.message),
  });
  const save = useMutation({
    mutationFn: () => api.ideas.saveStoryboard(idea.id, { storyboard: draft! }),
    onSuccess: () => {
      toast.success('Storyboard saved');
      onSaved();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const updateShot = (index: number, patch: Partial<StoryboardShot>) => setDraft((d) => (d ? { ...d, shots: d.shots.map((s, i) => (i === index ? { ...s, ...patch } : s)) } : d));
  const move = (index: number, by: -1 | 1) =>
    setDraft((d) => {
      if (!d) return d;
      const next = [...d.shots];
      const [shot] = next.splice(index, 1);
      next.splice(Math.max(0, Math.min(next.length, index + by)), 0, shot!);
      return { ...d, shots: next };
    });
  const working = plan.isPending || !!jobId;

  return (
    <div className="space-y-3 p-4">
      <div className="flex items-center gap-2">
        <LayoutPanelTop className="h-4 w-4 text-signal" />
        <h3 className="flex-1 font-display text-sm font-bold text-text">Storyboard</h3>
        {draft && dirty ? (
          <Button size="sm" variant="primary" disabled={save.isPending} onClick={() => save.mutate()}>
            Save changes
          </Button>
        ) : null}
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <NumberField label="Shots" value={shots} min={2} max={12} onChange={setShots} />
        <NumberField label="Seconds" value={seconds} min={5} max={180} onChange={setSeconds} />
        <label className="space-y-1">
          <span className="eyebrow">Aspect</span>
          <select value={aspect} onChange={(e) => setAspect(e.target.value as Storyboard['aspect'])} className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text">
            {(['9:16', '16:9', '1:1', '4:5'] as const).map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
        <div className="flex items-end">
          <Button className="w-full justify-center" variant={draft ? 'default' : 'primary'} disabled={working} onClick={() => plan.mutate()} icon={working ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : undefined}>
            {working ? (job.data?.progressMessage ?? 'Planning…') : draft ? 'Re-plan' : 'Plan shots'}
          </Button>
        </div>
      </div>
      <input value={style} onChange={(e) => setStyle(e.target.value)} placeholder="Shared look — e.g. soft morning light, 35mm, warm palette (optional)" className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-[11px] text-text outline-none placeholder:text-text-faint focus:border-signal-dim" />

      {draft ? (
        <ol className="space-y-2">
          {draft.shots.map((shot, index) => (
            <li key={index} className="rounded-2xl border border-line-bright/50 bg-panel-raised p-2">
              <div className="mb-1 flex items-center gap-1">
                <span className="flex-1 text-[10px] uppercase tracking-wide text-text-faint">Shot {index + 1}</span>
                <IconBtn title="Move up" disabled={index === 0} onClick={() => move(index, -1)} icon={ArrowUp} />
                <IconBtn title="Move down" disabled={index === draft.shots.length - 1} onClick={() => move(index, 1)} icon={ArrowDown} />
                <IconBtn title="Remove shot" disabled={draft.shots.length <= 1} onClick={() => setDraft({ ...draft, shots: draft.shots.filter((_, i) => i !== index) })} icon={Trash2} />
              </div>
              <textarea value={shot.prompt} onChange={(e) => updateShot(index, { prompt: e.target.value })} rows={2} className="w-full resize-y rounded-xl border border-line-bright/50 bg-ink p-1.5 font-code text-[11px] text-text outline-none focus:border-signal-dim" />
              <div className="mt-1 grid grid-cols-[1fr_72px] gap-1.5 sm:grid-cols-[120px_72px_1fr_1fr]">
                <select value={shot.camera} onChange={(e) => updateShot(index, { camera: e.target.value })} className="rounded-xl border border-line-bright/50 bg-ink px-1 py-1 text-[10px] text-text">
                  <option value="">Camera: as written</option>
                  {CAMERA_PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
                <input type="number" min={1} max={20} value={shot.durationSeconds} onChange={(e) => updateShot(index, { durationSeconds: Math.min(20, Math.max(1, Number(e.target.value) || 1)) })} className="rounded-xl border border-line-bright/50 bg-ink px-1 py-1 text-[10px] text-text" title="Seconds" />
                <input value={shot.caption} onChange={(e) => updateShot(index, { caption: e.target.value })} placeholder="On-screen words" className="rounded-xl border border-line-bright/50 bg-ink px-1.5 py-1 text-[10px] text-text placeholder:text-text-faint" />
                <input value={shot.voice} onChange={(e) => updateShot(index, { voice: e.target.value })} placeholder="Voice line" className="rounded-xl border border-line-bright/50 bg-ink px-1.5 py-1 text-[10px] text-text placeholder:text-text-faint" />
              </div>
            </li>
          ))}
          <li>
            <Button size="sm" icon={<Plus className="h-3 w-3" />} disabled={draft.shots.length >= 16} onClick={() => setDraft({ ...draft, shots: [...draft.shots, { prompt: 'Describe the shot', camera: '', durationSeconds: 5, caption: '', voice: '' }] })}>
              Add shot
            </Button>
          </li>
        </ol>
      ) : (
        <p className="text-[11px] text-text-faint">Plan the shots first — nothing is generated until you press Generate on a shot in the editor.</p>
      )}
    </div>
  );
}

function IconBtn({ title, onClick, disabled, icon: Icon }: { title: string; onClick: () => void; disabled?: boolean; icon: typeof Trash2 }) {
  return (
    <button type="button" title={title} disabled={disabled} onClick={onClick} className="grid size-6 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal disabled:opacity-30">
      <Icon className="h-3 w-3" />
    </button>
  );
}

function NumberField({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (v: number) => void }) {
  return (
    <label className="space-y-1">
      <span className="eyebrow">{label}</span>
      <input type="number" min={min} max={max} value={value} onChange={(e) => onChange(Math.min(max, Math.max(min, Number(e.target.value) || min)))} className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text" />
    </label>
  );
}
