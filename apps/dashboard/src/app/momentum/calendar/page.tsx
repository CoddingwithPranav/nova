'use client';

import { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, BedDouble, Camera, ChevronLeft, ChevronRight, ImagePlus, Sparkles, Wand2, X } from 'lucide-react';
import { CALENDAR_THEMES, addDays, dayCellState } from '@homelab/shared';
import { api } from '@/lib/api';
import { mo } from '@/lib/momentum-api';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { Glyph, tone } from '@/components/glyph';
import { QuestCard } from '@/components/mo/quest-card';
import { useMoRefresh } from '@/components/mo/use-momentum';
import { todayKey } from '@/components/wb/use-workboard';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const STATE_LABEL = { complete: 'Completed', partial: 'Partly done', missed: 'Missed', rest: 'Rest day' } as const;

function monthShift(month: string, by: number): string {
  const date = new Date(`${month}-15T12:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + by);
  return date.toISOString().slice(0, 7);
}

/**
 * Each month is a chapter with its own banner, title and intention; each day
 * shows the icons of what was done. Completed, partial, missed and rest look
 * different — and rest is never drawn as a miss.
 */
export default function MomentumCalendar() {
  const [month, setMonth] = useState(todayKey().slice(0, 7));
  const [openDay, setOpenDay] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['mo', 'calendar', month], queryFn: () => mo.calendar(month), refetchInterval: (q) => (q.state.data?.month.bannerJobId ? 8000 : false) });
  const data = query.data;
  const byDate = useMemo(() => new Map((data?.days ?? []).map((day) => [day.date, day])), [data]);
  const memoryDays = useMemo(() => new Set((data?.memories ?? []).map((memory) => memory.date)), [data]);
  if (!data) return <Skeleton className="h-[640px] rounded-[24px]" />;
  const first = `${month}-01`;
  const lead = (new Date(`${first}T12:00:00Z`).getUTCDay() + 6) % 7;
  const cells = Array.from({ length: 42 }, (_, index) => addDays(first, index - lead));
  const theme = CALENDAR_THEMES[data.month.theme] ?? CALENDAR_THEMES['dawn']!;
  const counts = { complete: 0, partial: 0, missed: 0, rest: 0 };
  for (const day of data.days) {
    const state = dayCellState(day, day.date, data.today);
    if (state in counts) counts[state as keyof typeof counts] += 1;
  }

  return (
    <div className="space-y-4">
      <MonthBanner data={data} month={month} theme={theme} onChange={() => void query.refetch()} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-label="Previous month" onClick={() => setMonth(monthShift(month, -1))} className="flex size-9 items-center justify-center rounded-full border border-line text-text-dim hover:text-text">
          <ChevronLeft size={16} />
        </button>
        <button type="button" aria-label="Next month" onClick={() => setMonth(monthShift(month, 1))} className="flex size-9 items-center justify-center rounded-full border border-line text-text-dim hover:text-text">
          <ChevronRight size={16} />
        </button>
        <button type="button" onClick={() => setMonth(todayKey().slice(0, 7))} className="h-9 px-3 text-xs text-text-dim hover:text-text">
          This month
        </button>
        <div className="ml-auto flex flex-wrap items-center gap-3 text-[11px] text-text-dim">
          {(Object.keys(STATE_LABEL) as (keyof typeof STATE_LABEL)[]).map((state) => (
            <span key={state} className="inline-flex items-center gap-1.5">
              <StateSwatch state={state} /> {STATE_LABEL[state]} <span className="tabular text-text-faint">{counts[state]}</span>
            </span>
          ))}
          <Link href={`/momentum/month/${month}`} className="inline-flex h-8 items-center gap-1 rounded-full bg-signal/15 px-3 font-semibold text-signal">
            <Sparkles size={12} /> Month celebration
          </Link>
        </div>
      </div>
      <div className="overflow-x-auto">
        <div className="grid min-w-[680px] grid-cols-7 gap-1.5">
          {WEEKDAYS.map((weekday) => (
            <div key={weekday} className="px-2 text-[11px] font-medium text-text-faint">
              {weekday}
            </div>
          ))}
          {cells.map((day) => {
            const summary = byDate.get(day);
            const state = dayCellState(summary, day, data.today);
            const outside = day.slice(0, 7) !== month;
            return (
              <button
                key={day}
                type="button"
                disabled={state === 'future' && !summary}
                onClick={() => setOpenDay(day)}
                className={clsx(
                  'relative flex min-h-24 flex-col rounded-2xl border p-2 text-left transition-colors',
                  outside && 'opacity-35',
                  state === 'complete' ? 'border-transparent' : state === 'today' ? 'border-signal/70' : 'border-line hover:border-line-bright',
                  state === 'future' && 'cursor-default',
                )}
                style={state === 'complete' ? { background: `color-mix(in oklab, ${tone(theme.from)} 20%, var(--color-panel))` } : state === 'partial' ? { background: `color-mix(in oklab, ${tone(theme.from)} 8%, var(--color-panel))` } : undefined}
              >
                <span className="flex items-center gap-1">
                  <span className={clsx('tabular text-[12px]', state === 'today' ? 'font-bold text-signal' : 'text-text-dim')}>{Number(day.slice(8))}</span>
                  {state !== 'empty' && state !== 'future' && state !== 'today' ? <StateSwatch state={state as keyof typeof STATE_LABEL} /> : null}
                  {memoryDays.has(day) ? <Camera size={10} className="ml-auto text-text-faint" /> : null}
                </span>
                <span className="mt-1 flex flex-wrap gap-1">
                  {state === 'rest' ? <BedDouble size={14} className="text-text-faint" /> : summary?.icons.slice(0, 6).map((icon, index) => <Glyph key={index} name={icon} size={13} style={{ color: tone(theme.from) }} />)}
                </span>
                {summary?.xp ? <span className="tabular mt-auto text-[10px] text-text-faint">+{summary.xp} XP</span> : null}
              </button>
            );
          })}
        </div>
      </div>
      {openDay ? <DayJournal date={openDay} onClose={() => setOpenDay(null)} onChange={() => void query.refetch()} /> : null}
    </div>
  );
}

function StateSwatch({ state }: { state: 'complete' | 'partial' | 'missed' | 'rest' }) {
  if (state === 'complete') return <span className="size-2 rounded-full" style={{ background: tone('state-completed') }} />;
  if (state === 'partial') return <span className="size-2 rounded-full border-2" style={{ borderColor: tone('state-completed') }} />;
  if (state === 'rest') return <span className="size-2 rounded-full" style={{ background: tone('category-network') }} />;
  return <span className="size-2 rounded-full border border-dashed" style={{ borderColor: tone('text-faint') }} />;
}

function MonthBanner({ data, month, theme, onChange }: { data: NonNullable<Awaited<ReturnType<typeof mo.calendar>>>; month: string; theme: { name: string; from: string; to: string }; onChange: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(data.month.title);
  const [intention, setIntention] = useState(data.month.intention);
  const file = useRef<HTMLInputElement>(null);
  const save = (body: Parameters<typeof mo.updateMonth>[1]) => mo.updateMonth(month, body).then(onChange, (error: Error) => toast.error(error.message));
  const label = new Date(`${month}-15T12:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  return (
    <section className="relative overflow-hidden rounded-[28px]" style={{ background: `linear-gradient(120deg, color-mix(in oklab, ${tone(theme.from)} 45%, var(--color-panel)), color-mix(in oklab, ${tone(theme.to)} 35%, var(--color-ink)))` }}>
      {data.month.bannerArtifactId ? (
        <img src={api.artifacts.contentUrl(data.month.bannerArtifactId)} alt="" className="absolute inset-0 size-full object-cover opacity-70" />
      ) : null}
      <div className="absolute inset-0" style={{ background: 'linear-gradient(90deg, color-mix(in oklab, var(--color-ink) 70%, transparent), transparent 70%)' }} />
      <div className="relative flex min-h-48 flex-wrap items-end gap-4 p-6 sm:p-8">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-text-dim">{label}</div>
          {editing ? (
            <div className="mt-1 max-w-lg space-y-2">
              <input value={title} onChange={(event) => setTitle(event.target.value)} className="input h-11 font-display text-[22px] font-semibold" />
              <input value={intention} onChange={(event) => setIntention(event.target.value)} placeholder="Your intention for the month" className="input" />
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(CALENDAR_THEMES).map(([key, option]) => (
                  <button key={key} type="button" aria-label={option.name} aria-pressed={data.month.theme === key} onClick={() => void save({ theme: key })} className="size-7 rounded-full ring-offset-2 ring-offset-[var(--color-panel)] aria-pressed:ring-2 aria-pressed:ring-text" style={{ background: `linear-gradient(135deg, ${tone(option.from)}, ${tone(option.to)})` }} />
                ))}
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={() => void save({ title, intention }).then(() => setEditing(false))} className="h-8 rounded-full bg-text px-4 text-xs font-semibold text-ink">
                  Save
                </button>
                <button type="button" onClick={() => setEditing(false)} className="h-8 px-2 text-xs text-text-dim">
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button type="button" onClick={() => setEditing(true)} className="text-left">
              <h2 className="font-display text-[34px] font-semibold leading-tight tracking-tight text-text">{data.month.title}</h2>
              <p className="mt-1 max-w-lg text-[15px] text-text-dim">{data.month.intention || 'Set an intention for this month'}</p>
            </button>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => file.current?.click()} className="glass inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs text-text">
            <ImagePlus size={13} /> Photo
          </button>
          <button
            type="button"
            disabled={!!data.month.bannerJobId}
            onClick={() => {
              const prompt = window.prompt('Describe the illustration', `${data.month.title}: a calm, hopeful landscape`);
              if (prompt?.trim()) void mo.banner(month, prompt.trim()).then(onChange, (error: Error) => toast.error(error.message));
            }}
            className="glass inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs text-text disabled:opacity-60"
          >
            <Wand2 size={13} /> {data.month.bannerJobId ? 'Drawing…' : 'Illustrate'}
          </button>
          <input
            ref={file}
            type="file"
            accept="image/*"
            hidden
            onChange={async (event) => {
              const chosen = event.target.files?.[0];
              if (!chosen) return;
              try {
                const artifact = await api.artifacts.upload(chosen);
                await save({ bannerArtifactId: artifact.id });
              } catch (error) {
                toast.error((error as Error).message);
              }
            }}
          />
        </div>
      </div>
      <div className="relative border-t border-text/10 bg-ink/30 px-6 py-2 text-[12px] text-text-dim sm:px-8">
        Chapter focus: {data.month.chapter.focus} · Boss: {data.month.chapter.boss}
      </div>
    </section>
  );
}

function DayJournal({ date, onClose, onChange }: { date: string; onClose: () => void; onChange: () => void }) {
  const refresh = useMoRefresh();
  const query = useQuery({ queryKey: ['mo', 'day', date], queryFn: () => mo.day(date) });
  const data = query.data;
  const [journal, setJournal] = useState<string | null>(null);
  const label = new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const save = (body: Parameters<typeof mo.updateDay>[1]) => mo.updateDay(date, body).then(() => (query.refetch(), onChange(), refresh()));
  return (
    <>
      <div className="fixed inset-0 z-40 bg-ink/50" onClick={onClose} aria-hidden />
      <aside className="glass panel-in fixed inset-y-2 right-2 z-50 flex w-[min(520px,calc(100vw-1rem))] flex-col overflow-hidden rounded-[22px]" role="dialog" aria-label={label}>
        <header className="flex items-center gap-2 border-b border-line px-5 py-3">
          <h2 className="font-display text-[17px] font-semibold text-text">{label}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="ml-auto text-text-faint hover:text-text">
            <X size={17} />
          </button>
        </header>
        {!data ? (
          <Skeleton className="m-5 h-40 rounded-2xl" />
        ) : (
          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
            <div className="flex items-center gap-3 text-[13px] text-text-dim">
              <span className="tabular font-semibold text-text">+{data.xp} XP</span>
              <button type="button" onClick={() => void save({ isRest: !data.day?.isRest })} className="ml-auto inline-flex items-center gap-1.5 text-xs text-text-dim hover:text-text">
                <BedDouble size={13} /> {data.day?.isRest ? 'Rest day — undo' : 'Mark as rest day'}
              </button>
            </div>
            {data.day?.mattersMost ? (
              <p className="text-[13px] text-text-dim">
                <span className="font-medium text-text">What mattered most:</span> {data.day.mattersMost}
              </p>
            ) : null}
            {data.day?.proudOf ? (
              <p className="text-[13px] text-text-dim">
                <span className="font-medium text-text">Proud of:</span> {data.day.proudOf}
              </p>
            ) : null}
            {data.quests.length ? (
              <div className="space-y-2">
                {data.quests.map((quest) => (
                  <QuestCard key={quest.id} quest={quest} />
                ))}
              </div>
            ) : (
              <p className="text-[13px] text-text-faint">No quests that day.</p>
            )}
            {data.meditations.length ? <p className="text-[13px] text-text-dim">Meditated {data.meditations.reduce((sum, entry) => sum + entry.minutes, 0)} minutes.</p> : null}
            {data.achievements.length ? (
              <div className="flex flex-wrap gap-2">
                {data.achievements.map((achievement) => (
                  <span key={achievement.key} className="inline-flex items-center gap-1.5 rounded-full bg-state-cancelled/15 px-3 py-1 text-xs text-text">
                    <Glyph name={achievement.icon} size={12} /> {achievement.title}
                  </span>
                ))}
              </div>
            ) : null}
            {data.memories.map((memory) => (
              <figure key={memory.id} className="overflow-hidden rounded-2xl border border-line">
                {memory.artifactId ? (
                  <img src={api.artifacts.contentUrl(memory.artifactId)} alt={memory.title} className="w-full object-cover" />
                ) : null}
                <figcaption className="p-3 text-[13px] text-text">{memory.title}</figcaption>
              </figure>
            ))}
            <label className="block space-y-1.5">
              <span className="text-[12px] font-medium text-text-faint">Journal</span>
              <textarea value={journal ?? data.day?.journal ?? ''} onChange={(event) => setJournal(event.target.value)} onBlur={() => journal !== null && void save({ journal })} placeholder="How was the day?" className="input min-h-28 py-2" />
            </label>
            <Link href="/momentum/happiness" className="inline-flex items-center gap-1 text-[12px] text-text-dim hover:text-signal">
              Add a memory <ArrowRight size={12} />
            </Link>
          </div>
        )}
      </aside>
    </>
  );
}

