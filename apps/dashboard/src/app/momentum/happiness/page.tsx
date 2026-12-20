'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Camera, Check, Dices, Trash2 } from 'lucide-react';
import { HAPPINESS_ACTIVITIES, HAPPINESS_CATEGORIES, REGIONS, surpriseMe, type HappinessActivity } from '@homelab/shared';
import { api } from '@/lib/api';
import { mo } from '@/lib/momentum-api';
import { useToast } from '@/components/ui/toast';
import { Glyph, tone } from '@/components/glyph';
import { useCelebrate, useMoRefresh } from '@/components/mo/use-momentum';
import { todayKey } from '@/components/wb/use-workboard';

const TONE = REGIONS.HAPPINESS.tone;

/** Happiness Island: one small, finite adventure on demand, and a garden of memories (spec §7). */
export default function HappinessPage() {
  return (
    <div className="space-y-6">
      <Surprise />
      <Library />
      <Garden />
    </div>
  );
}

function Surprise() {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const [minutes, setMinutes] = useState(30);
  const [budget, setBudget] = useState<'free' | 'low' | 'medium'>('free');
  const [energy, setEnergy] = useState<'low' | 'medium' | 'high'>('medium');
  const [where, setWhere] = useState<'home' | 'outside' | 'anywhere'>('anywhere');
  const [seen, setSeen] = useState<string[]>([]);
  const [pick, setPick] = useState<HappinessActivity | null>(null);
  const [done, setDone] = useState(false);
  const roll = () => {
    const next = surpriseMe({ minutes, budget, energy, where, exclude: seen }, Math.floor(Math.random() * 1000));
    setPick(next);
    setSeen((list) => [...list.slice(-6), next.key]);
    setDone(false);
  };
  const seg = <T extends string | number>(value: T, options: readonly T[], set: (value: T) => void, format: (value: T) => string = String) => (
    <div className="glass flex rounded-full p-0.5">
      {options.map((option) => (
        <button key={String(option)} type="button" aria-pressed={value === option} onClick={() => set(option)} className={clsx('h-8 rounded-full px-3 text-xs capitalize', value === option ? 'bg-panel-raised font-semibold text-text' : 'text-text-dim')}>
          {format(option)}
        </button>
      ))}
    </div>
  );
  return (
    <section className="relative overflow-hidden rounded-[28px] p-6 sm:p-8" style={{ background: `radial-gradient(120% 120% at 10% 0%, color-mix(in oklab, ${tone(TONE)} 26%, var(--color-panel)), var(--color-panel) 70%)` }}>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <h2 className="font-display text-[28px] font-semibold text-text">Surprise me</h2>
          <p className="text-[14px] text-text-dim">One small thing to enjoy — finite, offline, easy to start. Never an endless list.</p>
          <div className="flex flex-wrap gap-2">
            {seg(minutes, [5, 15, 30, 60, 180] as const, setMinutes, (value) => (value >= 60 ? `${value / 60}h` : `${value}m`))}
            {seg(budget, ['free', 'low', 'medium'] as const, setBudget)}
          </div>
          <div className="flex flex-wrap gap-2">
            {seg(energy, ['low', 'medium', 'high'] as const, setEnergy, (value) => `${value} energy`)}
            {seg(where, ['home', 'outside', 'anywhere'] as const, setWhere)}
          </div>
          <button type="button" onClick={roll} className="inline-flex h-12 items-center gap-2 rounded-full px-6 text-[15px] font-semibold text-ink" style={{ background: tone(TONE) }}>
            <Dices size={17} /> {pick ? 'Another one' : 'Surprise me'}
          </button>
        </div>
        <div className="flex items-center">
          {pick ? (
            <article key={pick.key} className="panel mo-rise w-full rounded-[24px] p-6">
              <div className="flex items-center gap-2 text-[12px]" style={{ color: tone(TONE) }}>
                <Glyph name={HAPPINESS_CATEGORIES[pick.category].icon} size={14} />
                {HAPPINESS_CATEGORIES[pick.category].label} · {pick.minutes >= 60 ? `${pick.minutes / 60} h` : `${pick.minutes} min`} · {pick.budget}
              </div>
              <h3 className="mt-2 font-display text-[26px] font-semibold leading-tight text-text">{pick.title}</h3>
              <div className="mt-5 flex flex-wrap gap-2">
                {done ? (
                  <span className="inline-flex h-10 items-center gap-1.5 text-[14px] text-text">
                    <Check size={16} style={{ color: tone(TONE) }} /> Enjoy it — that was the point.
                  </span>
                ) : (
                  <button type="button" onClick={() => void mo.completeActivity(pick.key, pick.minutes).then((result) => (celebrate(result.celebration), refresh(), setDone(true)))} className="h-10 rounded-full bg-text px-5 text-[14px] font-semibold text-ink">
                    I did it
                  </button>
                )}
              </div>
            </article>
          ) : (
            <div className="w-full rounded-[24px] border border-dashed border-line-bright/60 p-8 text-center text-[14px] text-text-faint">Set how much time you have, then press Surprise me.</div>
          )}
        </div>
      </div>
    </section>
  );
}

function Library() {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const [category, setCategory] = useState<keyof typeof HAPPINESS_CATEGORIES>('creative');
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="font-display text-[20px] font-semibold text-text">Things to enjoy</h2>
        <div className="ml-auto flex flex-wrap gap-1.5">
          {(Object.keys(HAPPINESS_CATEGORIES) as (keyof typeof HAPPINESS_CATEGORIES)[]).map((key) => (
            <button key={key} type="button" aria-pressed={category === key} onClick={() => setCategory(key)} className={clsx('inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs', category === key ? 'bg-text font-semibold text-ink' : 'border border-line text-text-dim hover:text-text')}>
              <Glyph name={HAPPINESS_CATEGORIES[key].icon} size={13} />
              {HAPPINESS_CATEGORIES[key].label}
            </button>
          ))}
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {HAPPINESS_ACTIVITIES.filter((activity) => activity.category === category).map((activity) => (
          <div key={activity.key} className="panel group flex items-center gap-3 rounded-2xl px-4 py-3">
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] text-text">{activity.title}</span>
              <span className="block text-[11px] capitalize text-text-faint">
                {activity.minutes >= 60 ? `${activity.minutes / 60} h` : `${activity.minutes} min`} · {activity.budget} · {activity.where}
              </span>
            </span>
            <button type="button" onClick={() => void mo.completeActivity(activity.key, activity.minutes).then((result) => (celebrate(result.celebration), refresh()))} className="h-8 rounded-full border border-line px-3 text-xs text-text-dim opacity-0 transition-opacity hover:border-signal/60 hover:text-text group-hover:opacity-100">
              Did it
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}

function Garden() {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const toast = useToast();
  const memories = useQuery({ queryKey: ['mo', 'memories'], queryFn: () => mo.memories() });
  const file = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState({ title: '', note: '', place: '', people: '', category: 'moment', date: todayKey() });
  const [photo, setPhoto] = useState<{ id: string; url: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const month = todayKey().slice(0, 7);
  const save = async () => {
    try {
      const result = await mo.createMemory({ ...draft, artifactId: photo?.id ?? null });
      celebrate(result.celebration);
      setDraft({ title: '', note: '', place: '', people: '', category: 'moment', date: todayKey() });
      setPhoto(null);
      void memories.refetch();
      void refresh();
    } catch (error) {
      toast.error((error as Error).message);
    }
  };
  return (
    <section className="space-y-4">
      <div className="flex items-center gap-2">
        <h2 className="font-display text-[20px] font-semibold text-text">Memory Garden</h2>
        <Link href={`/momentum/month/${month}`} className="ml-auto inline-flex items-center gap-1 text-[12px] text-text-dim hover:text-signal">
          This month’s memory page <ArrowRight size={12} />
        </Link>
      </div>
      <p className="-mt-2 text-[13px] text-text-dim">Life is experiences, not just productivity. Save one moment a week — a place, a person, something you learned.</p>
      <div className="panel grid gap-3 rounded-[22px] p-4 md:grid-cols-[160px_minmax(0,1fr)]">
        <button type="button" onClick={() => file.current?.click()} className="relative flex aspect-square items-center justify-center overflow-hidden rounded-2xl border border-dashed border-line-bright/60 text-text-faint hover:border-signal/60">
          {photo ? (
            <img src={photo.url} alt="" className="absolute inset-0 size-full object-cover" />
          ) : (
            <span className="flex flex-col items-center gap-1 text-xs">
              <Camera size={20} /> {uploading ? 'Uploading…' : 'Add a photo'}
            </span>
          )}
        </button>
        <input
          ref={file}
          type="file"
          accept="image/*"
          hidden
          onChange={async (event) => {
            const chosen = event.target.files?.[0];
            if (!chosen) return;
            setUploading(true);
            try {
              const artifact = await api.artifacts.upload(chosen);
              setPhoto({ id: artifact.id, url: api.artifacts.contentUrl(artifact.id) });
            } catch (error) {
              toast.error((error as Error).message);
            } finally {
              setUploading(false);
            }
          }}
        />
        <div className="grid gap-2 sm:grid-cols-2">
          <input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} placeholder="What happened?" className="input sm:col-span-2" />
          <textarea value={draft.note} onChange={(event) => setDraft({ ...draft, note: event.target.value })} placeholder="A few words to remember it by" className="input min-h-16 py-2 sm:col-span-2" />
          <input value={draft.place} onChange={(event) => setDraft({ ...draft, place: event.target.value })} placeholder="Where" className="input" />
          <input value={draft.people} onChange={(event) => setDraft({ ...draft, people: event.target.value })} placeholder="Who with" className="input" />
          <select value={draft.category} onChange={(event) => setDraft({ ...draft, category: event.target.value })} className="input">
            {['moment', 'place', 'people', 'learned', 'achievement', 'adventure'].map((option) => (
              <option key={option}>{option}</option>
            ))}
          </select>
          <div className="flex gap-2">
            <input type="date" value={draft.date} onChange={(event) => setDraft({ ...draft, date: event.target.value })} className="input" />
            <button type="button" disabled={!draft.title.trim()} onClick={() => void save()} className="h-9 shrink-0 rounded-full px-4 text-xs font-semibold text-ink disabled:opacity-40" style={{ background: tone(TONE) }}>
              Plant it
            </button>
          </div>
        </div>
      </div>
      <div className="columns-2 gap-3 md:columns-3 xl:columns-4">
        {(memories.data ?? []).map((memory) => (
          <figure key={memory.id} className="panel group relative mb-3 break-inside-avoid overflow-hidden rounded-[20px]">
            {memory.artifactId ? (
              <img src={api.artifacts.contentUrl(memory.artifactId)} alt={memory.title} className="w-full object-cover" />
            ) : (
              <div className="flex h-24 items-center justify-center" style={{ background: `color-mix(in oklab, ${tone(TONE)} 14%, transparent)` }}>
                <Glyph name="sprout" size={22} style={{ color: tone(TONE) }} />
              </div>
            )}
            <figcaption className="p-3">
              <div className="text-[13px] font-semibold text-text">{memory.title}</div>
              {memory.note ? <p className="mt-0.5 text-[12px] text-text-dim">{memory.note}</p> : null}
              <div className="mt-1 text-[11px] text-text-faint">
                {new Date(`${memory.date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                {memory.place ? ` · ${memory.place}` : ''}
                {memory.people ? ` · with ${memory.people}` : ''}
              </div>
            </figcaption>
            <button type="button" aria-label="Remove memory" onClick={() => void mo.deleteMemory(memory.id).then(() => memories.refetch())} className="absolute right-2 top-2 flex size-7 items-center justify-center rounded-full bg-ink/60 text-text-faint opacity-0 hover:text-state-failed group-hover:opacity-100">
              <Trash2 size={12} />
            </button>
          </figure>
        ))}
      </div>
      {memories.data?.length === 0 ? <p className="text-center text-[13px] text-text-faint">Your garden is waiting for its first memory.</p> : null}
    </section>
  );
}
