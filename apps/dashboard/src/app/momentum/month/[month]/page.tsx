'use client';

import { use, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Printer, Sparkles } from 'lucide-react';
import { CALENDAR_THEMES, REGIONS, REGION_IDS } from '@homelab/shared';
import { api } from '@/lib/api';
import { mo } from '@/lib/momentum-api';
import { Skeleton } from '@/components/ui/skeleton';
import { Glyph, tone } from '@/components/glyph';
import { useMoRefresh } from '@/components/mo/use-momentum';

/**
 * The end-of-month celebration (spec §13): a poster of what the month held,
 * built to be saved or shared — so it leaves out every private note, journal
 * line and feeling. Print saves it as a PDF or image.
 */
export default function MonthPoster({ params }: { params: Promise<{ month: string }> }) {
  const { month } = use(params);
  const refresh = useMoRefresh();
  const query = useQuery({ queryKey: ['mo', 'month', month], queryFn: () => mo.monthSummary(month) });
  const [reflection, setReflection] = useState<string | null>(null);
  const data = query.data;
  if (!data) return <Skeleton className="mx-auto h-[720px] max-w-3xl rounded-[28px]" />;
  const theme = CALENDAR_THEMES[data.theme] ?? CALENDAR_THEMES['dawn']!;
  const label = new Date(`${month}-15T12:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const maxRegion = Math.max(1, ...Object.values(data.regionXp));
  return (
    <div className="mx-auto w-full max-w-3xl space-y-4">
      <div className="flex items-center gap-2 print:hidden">
        <Link href="/momentum/calendar" className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs text-text-dim hover:text-text">
          <ArrowLeft size={14} /> Calendar
        </Link>
        <span className="text-[11px] text-text-faint">Private notes are never on the poster.</span>
        <button type="button" onClick={() => window.print()} className="ml-auto inline-flex h-9 items-center gap-1.5 rounded-full border border-line px-4 text-xs text-text hover:border-signal/60">
          <Printer size={13} /> Save or share
        </button>
        {!data.celebratedAt ? (
          <button type="button" onClick={() => void mo.updateMonth(month, { celebrated: true, ...(reflection !== null ? { reflection } : {}) }).then(() => (query.refetch(), refresh()))} className="inline-flex h-9 items-center gap-1.5 rounded-full bg-signal px-4 text-xs font-semibold text-ink">
            <Sparkles size={13} /> Celebrate
          </button>
        ) : null}
      </div>

      <article className="overflow-hidden rounded-[32px] border border-line-bright/50" style={{ background: `linear-gradient(160deg, color-mix(in oklab, ${tone(theme.from)} 40%, var(--color-panel)), color-mix(in oklab, ${tone(theme.to)} 22%, var(--color-ink)) 70%)` }}>
        {data.bannerArtifactId ? (
          <img src={api.artifacts.contentUrl(data.bannerArtifactId)} alt="" className="h-52 w-full object-cover" />
        ) : null}
        <div className="space-y-8 p-8 sm:p-10">
          <header>
            <div className="text-[13px] font-semibold text-text-dim">{label}</div>
            <h1 className="mt-1 font-display text-[44px] font-semibold leading-none tracking-tight text-text">{data.title}</h1>
            {data.intention ? <p className="mt-3 text-[16px] text-text-dim">{data.intention}</p> : null}
          </header>

          <div className="tabular grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Big value={`+${data.xpGained}`} label="XP earned" />
            <Big value={String(data.activeDays)} label="active days" />
            <Big value={String(data.questsDone)} label="quests done" />
            <Big value={data.consistency === null ? '—' : `${data.consistency}%`} label="consistency" />
          </div>

          <div className="flex flex-wrap items-center gap-4 rounded-[22px] bg-ink/25 p-5">
            <div>
              <div className="text-[12px] text-text-dim">Level</div>
              <div className="font-display text-[22px] font-semibold text-text">
                {data.levelStart.level} → {data.levelEnd.level}
              </div>
              <div className="text-[12px] text-text-faint">{data.levelEnd.title}</div>
            </div>
            <div className="min-w-48 flex-1 space-y-1.5">
              {REGION_IDS.map((region) => (
                <div key={region} className="flex items-center gap-2 text-[12px]">
                  <span className="w-20 text-text-dim">{REGIONS[region].short}</span>
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-ink/40">
                    <div className="h-full rounded-full" style={{ width: `${(data.regionXp[region] / maxRegion) * 100}%`, background: tone(REGIONS[region].tone) }} />
                  </div>
                  <span className="tabular w-12 text-right text-text-faint">{data.regionXp[region]}</span>
                </div>
              ))}
            </div>
          </div>

          {data.memories.length ? (
            <section>
              <h2 className="mb-3 font-display text-[18px] font-semibold text-text">Moments</h2>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {data.memories.slice(0, 9).map((memory) => (
                  <figure key={memory.id} className="overflow-hidden rounded-2xl bg-ink/30">
                    {memory.artifactId ? (
                      <img src={api.artifacts.contentUrl(memory.artifactId)} alt={memory.title} className="aspect-square w-full object-cover" />
                    ) : (
                      <div className="flex aspect-square items-center justify-center">
                        <Glyph name="sprout" size={24} className="text-text-faint" />
                      </div>
                    )}
                    <figcaption className="p-2 text-[12px] text-text">
                      {memory.title}
                      {memory.place ? <span className="block text-[11px] text-text-faint">{memory.place}</span> : null}
                    </figcaption>
                  </figure>
                ))}
              </div>
            </section>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <section>
              <h2 className="mb-2 font-display text-[16px] font-semibold text-text">Achievements</h2>
              {data.achievements.length ? (
                <ul className="space-y-1.5">
                  {data.achievements.map((achievement) => (
                    <li key={achievement.key} className="flex items-center gap-2 text-[13px] text-text">
                      <Glyph name={achievement.icon} size={14} style={{ color: tone('state-cancelled') }} /> {achievement.title}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-[13px] text-text-faint">A steady month — the kind that builds the next one.</p>
              )}
            </section>
            <section>
              <h2 className="mb-2 font-display text-[16px] font-semibold text-text">Also this month</h2>
              <ul className="space-y-1 text-[13px] text-text-dim">
                <li>{data.meditations.count} meditations · {data.meditations.minutes} minutes</li>
                <li>{data.missionsDone} career missions completed</li>
                {data.bosses.map((boss) => (
                  <li key={boss.title}>
                    Boss: {boss.title} {boss.done ? '— defeated' : ''}
                  </li>
                ))}
                {data.restDays ? <li>{data.restDays} rest days, well taken</li> : null}
              </ul>
            </section>
          </div>

          <section className="print:hidden">
            <h2 className="mb-2 font-display text-[16px] font-semibold text-text">Your reflection</h2>
            <textarea value={reflection ?? data.reflection ?? ''} onChange={(event) => setReflection(event.target.value)} onBlur={() => reflection !== null && void mo.updateMonth(month, { reflection })} placeholder="What are you proud of this month? What will you carry forward?" className="input min-h-24 py-2" />
          </section>

          <footer className="rounded-[22px] border border-text/10 p-5">
            <div className="text-[12px] text-text-dim">Next chapter</div>
            <div className="font-display text-[20px] font-semibold text-text">{data.next.title}</div>
            <div className="text-[13px] text-text-dim">
              {data.next.focus} Boss: {data.next.boss}
            </div>
          </footer>
        </div>
      </article>
    </div>
  );
}

function Big({ value, label }: { value: string; label: string }) {
  return (
    <div className="rounded-[20px] bg-ink/25 px-4 py-3">
      <div className="font-display text-[28px] font-semibold text-text">{value}</div>
      <div className="text-[12px] text-text-dim">{label}</div>
    </div>
  );
}
