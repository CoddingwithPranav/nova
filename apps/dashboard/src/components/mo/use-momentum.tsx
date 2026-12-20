'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { REGIONS, type MoCelebration } from '@homelab/shared';
import { mo } from '@/lib/momentum-api';
import { Glyph, tone } from '../glyph';

export const MO_KEY = ['mo'] as const;

export function useToday() {
  return useQuery({ queryKey: [...MO_KEY, 'today'], queryFn: mo.today, staleTime: 10_000 });
}

export function useMoRefresh() {
  const client = useQueryClient();
  return useCallback(() => client.invalidateQueries({ queryKey: MO_KEY }), [client]);
}

const CelebrateContext = createContext<(celebration: MoCelebration | null | undefined) => void>(() => undefined);

export function useCelebrate() {
  return useContext(CelebrateContext);
}

/**
 * The moment after doing something real: XP, and — when it happened — a new
 * level, a region growing, an achievement, an unlock. It says what was earned
 * and gets out of the way; nothing here ever reports a loss.
 */
export function CelebrationProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<(MoCelebration & { key: number }) | null>(null);
  const celebrate = useCallback((celebration: MoCelebration | null | undefined) => {
    if (!celebration || (celebration.xp <= 0 && !celebration.achievements.length && !celebration.unlocks.length && !celebration.leveledUp)) return;
    setCurrent({ ...celebration, key: Date.now() });
  }, []);
  useEffect(() => {
    if (!current) return;
    const big = current.leveledUp || current.regionStageUp || current.achievements.length;
    const timer = window.setTimeout(() => setCurrent(null), big ? 6500 : 2600);
    return () => window.clearTimeout(timer);
  }, [current]);

  return (
    <CelebrateContext.Provider value={celebrate}>
      {children}
      {current ? <Celebration key={current.key} celebration={current} onClose={() => setCurrent(null)} /> : null}
    </CelebrateContext.Provider>
  );
}

const CONFETTI_TONES = ['signal', 'state-completed', 'state-cancelled', 'category-ai', 'state-waiting', 'category-media'];

function Celebration({ celebration, onClose }: { celebration: MoCelebration; onClose: () => void }) {
  const big = celebration.leveledUp || !!celebration.regionStageUp || celebration.achievements.length > 0;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-[70] flex justify-center px-4" role="status" aria-live="polite">
      {big ? (
        <div className="mo-confetti pointer-events-none fixed inset-0 overflow-hidden" aria-hidden>
          {Array.from({ length: 36 }, (_, index) => (
            <span
              key={index}
              style={{
                left: `${(index * 37) % 100}%`,
                background: tone(CONFETTI_TONES[index % CONFETTI_TONES.length]!),
                animationDelay: `${(index % 9) * 70}ms`,
                animationDuration: `${1800 + ((index * 53) % 900)}ms`,
                ['--drift' as string]: `${((index * 29) % 120) - 60}px`,
              }}
            />
          ))}
        </div>
      ) : null}
      <button type="button" onClick={onClose} className="glass mo-rise pointer-events-auto flex max-w-md items-center gap-3 rounded-[22px] px-4 py-3 text-left shadow-[0_18px_40px_-18px_color-mix(in_oklab,var(--color-ink)_90%,transparent)]">
        <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl" style={{ background: `color-mix(in oklab, ${tone(celebration.regionStageUp ? REGIONS[celebration.regionStageUp.region].tone : 'signal')} 22%, transparent)` }}>
          <Glyph
            name={celebration.achievements[0]?.icon ?? (celebration.regionStageUp ? REGIONS[celebration.regionStageUp.region].icon : celebration.leveledUp ? 'trophy' : 'sparkles')}
            size={20}
            style={{ color: tone(celebration.regionStageUp ? REGIONS[celebration.regionStageUp.region].tone : 'signal') }}
          />
        </span>
        <span className="min-w-0">
          <span className="block font-display text-[15px] font-semibold text-text">{celebration.message}</span>
          <span className="block text-xs text-text-dim">
            {celebration.xp > 0 ? `+${celebration.xp} XP` : ''}
            {celebration.achievements.length > 1 ? ` · ${celebration.achievements.map((achievement) => achievement.title).join(', ')}` : ''}
            {celebration.unlocks.length ? ` · Unlocked ${celebration.unlocks.map((unlock) => unlock.name).join(', ')}` : ''}
          </span>
        </span>
      </button>
    </div>
  );
}

/** "Good evening, Alex" — the greeting a person sees first. */
export function greeting(hour: number): string {
  if (hour < 5) return 'Still up';
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}
