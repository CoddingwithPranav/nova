'use client';

import { useQuery } from '@tanstack/react-query';
import { Check, Lock } from 'lucide-react';
import { REGIONS, REGION_IDS, REGION_STAGE_XP } from '@homelab/shared';
import { mo } from '@/lib/momentum-api';
import { Skeleton } from '@/components/ui/skeleton';
import { Glyph, tone } from '@/components/glyph';
import { World } from '@/components/mo/world';
import { useToday } from '@/components/mo/use-momentum';

const FED_BY: Record<string, string> = {
  MIND: 'Meditation, Pause & Choose, mind challenges, reset exercises',
  KNOWLEDGE: 'English, reading, daily challenges, lessons, card reviews',
  STRENGTH: 'Movement, workouts, walks',
  CAREER: 'Technical learning, missions, job applications, boss battles',
  HAPPINESS: 'Fun activities, memories, adventures',
};

/** The five regions, how far each has grown, and what grows it next. */
export default function WorldPage() {
  const today = useToday();
  const achievements = useQuery({ queryKey: ['mo', 'achievements'], queryFn: mo.achievements });
  const data = today.data;
  if (!data) return <Skeleton className="h-96 rounded-[24px]" />;
  return (
    <div className="space-y-6">
      <World regions={data.regions} hour={data.hour} />
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
        {REGION_IDS.map((region) => {
          const spec = REGIONS[region];
          const entry = data.regions.find((item) => item.region === region)!;
          const next = REGION_STAGE_XP[entry.stage + 1];
          return (
            <section key={region} id={region} className="panel scroll-mt-20 rounded-[22px] p-4">
              <div className="flex items-center gap-2">
                <span className="flex size-9 items-center justify-center rounded-xl" style={{ background: `color-mix(in oklab, ${tone(spec.tone)} 18%, transparent)` }}>
                  <Glyph name={spec.icon} size={17} style={{ color: tone(spec.tone) }} />
                </span>
                <div className="min-w-0">
                  <h2 className="truncate text-[14px] font-semibold text-text">{spec.name}</h2>
                  <div className="tabular text-[11px] text-text-faint">
                    {entry.xp} XP{next ? ` · ${next - entry.xp} to stage ${entry.stage + 1}` : ' · fully grown'}
                  </div>
                </div>
              </div>
              <ol className="mt-3 space-y-1.5">
                {spec.stages.map((stage, index) => (
                  <li key={stage} className="flex items-center gap-2 text-[12px]">
                    {index <= entry.stage ? <Check size={12} strokeWidth={3} style={{ color: tone(spec.tone) }} /> : <Lock size={11} className="text-text-faint" />}
                    <span className={index <= entry.stage ? 'text-text' : 'text-text-faint'}>{stage}</span>
                  </li>
                ))}
              </ol>
              <p className="mt-3 text-[11px] leading-snug text-text-faint">Grows with: {FED_BY[region]}</p>
            </section>
          );
        })}
      </div>

      <section>
        <h2 className="mb-3 font-display text-[20px] font-semibold text-text">Achievements</h2>
        {achievements.data ? (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {achievements.data.achievements.map((achievement) => (
              <div key={achievement.key} className={achievement.unlockedAt ? 'panel flex items-center gap-3 rounded-2xl p-3' : 'flex items-center gap-3 rounded-2xl border border-dashed border-line p-3 opacity-60'}>
                <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl" style={{ background: achievement.unlockedAt ? 'color-mix(in oklab, var(--color-state-cancelled) 20%, transparent)' : 'var(--color-panel)' }}>
                  <Glyph name={achievement.icon} size={18} style={{ color: tone(achievement.unlockedAt ? 'state-cancelled' : 'text-faint') }} />
                </span>
                <span className="min-w-0">
                  <span className="block text-[13px] font-semibold text-text">{achievement.title}</span>
                  <span className="block text-[11px] text-text-dim">{achievement.description}</span>
                </span>
              </div>
            ))}
          </div>
        ) : (
          <Skeleton className="h-40 rounded-[20px]" />
        )}
      </section>
    </div>
  );
}
