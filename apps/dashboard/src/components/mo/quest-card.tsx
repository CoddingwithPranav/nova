'use client';

import { useState } from 'react';
import clsx from 'clsx';
import { Check, Undo2 } from 'lucide-react';
import { QUEST_LEVELS, QUEST_LEVEL_LABEL, REGIONS, type MoQuestDto, type QuestLevel } from '@homelab/shared';
import { mo } from '@/lib/momentum-api';
import { Glyph, tone } from '../glyph';
import { useToast } from '../ui/toast';
import { useCelebrate, useMoRefresh } from './use-momentum';

const SLOT_LABEL = { MAIN: 'Main quest', SIDE: 'Side quest', BONUS: 'Bonus adventure' } as const;

function optionOf(quest: MoQuestDto, level: QuestLevel) {
  return level === 'EASY' ? quest.options.easy : level === 'NORMAL' ? quest.options.normal : quest.options.challenge;
}

/**
 * One quest at three sizes. Choose the size that fits your energy; "I started"
 * is the minimum action and is celebrated on its own, "Done" is the whole
 * thing. A finished quest can be undone the same day — a tap is not a vow.
 */
export function QuestCard({ quest, rest }: { quest: MoQuestDto; rest?: boolean }) {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const toast = useToast();
  const [level, setLevel] = useState<QuestLevel>(quest.level ?? 'NORMAL');
  const [busy, setBusy] = useState(false);
  const region = REGIONS[quest.region];
  const main = quest.slot === 'MAIN';
  const done = quest.state === 'DONE';
  const started = quest.state === 'STARTED';
  const set = async (state: 'OPEN' | 'STARTED' | 'DONE') => {
    setBusy(true);
    try {
      const result = await mo.updateQuest(quest.id, { level, state });
      if (state !== 'OPEN') celebrate(result.celebration);
      await refresh();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const chosen = optionOf(quest, done || started ? (quest.level ?? level) : level);

  return (
    <article
      className={clsx('group relative overflow-hidden rounded-[22px] border transition-colors', main ? 'p-5 sm:p-6' : 'p-4', done ? 'border-transparent' : 'border-line-bright/50 bg-panel/70', rest && !done && 'opacity-60')}
      style={done ? { background: `color-mix(in oklab, ${tone(region.tone)} 14%, var(--color-panel))` } : undefined}
    >
      {main && !done ? <div className="pointer-events-none absolute -right-16 -top-16 size-48 rounded-full opacity-25 blur-2xl" style={{ background: tone(region.tone) }} /> : null}
      <div className="relative flex items-start gap-3">
        <span className={clsx('flex shrink-0 items-center justify-center rounded-2xl', main ? 'size-12' : 'size-10')} style={{ background: `color-mix(in oklab, ${tone(region.tone)} ${done ? 30 : 18}%, transparent)` }}>
          {done ? <Check size={main ? 22 : 18} strokeWidth={3} style={{ color: tone(region.tone) }} /> : <Glyph name={quest.icon} size={main ? 22 : 18} style={{ color: tone(region.tone) }} />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[11px] font-medium" style={{ color: tone(region.tone) }}>
            {SLOT_LABEL[quest.slot]}
            <span className="text-text-faint">· {region.name}</span>
          </div>
          <h3 className={clsx('font-display font-semibold leading-tight text-text', main ? 'mt-1 text-[22px]' : 'mt-0.5 text-[16px]')}>{quest.title}</h3>
          <p className={clsx('mt-1 text-text-dim', main ? 'text-[15px]' : 'text-[13px]')}>
            {chosen.text}
            <span className="tabular text-text-faint"> · {chosen.minutes} min</span>
          </p>
        </div>
        {done || started ? (
          <div className="flex flex-col items-end gap-1">
            <span className="tabular text-[13px] font-semibold" style={{ color: tone(region.tone) }}>
              +{quest.xp} XP
            </span>
            <button type="button" disabled={busy} onClick={() => void set('OPEN')} className="inline-flex items-center gap-1 text-[11px] text-text-faint opacity-0 hover:text-text group-hover:opacity-100" title="Undo">
              <Undo2 size={11} /> Undo
            </button>
          </div>
        ) : null}
      </div>

      {!done ? (
        <div className="relative mt-4 flex flex-wrap items-center gap-2">
          <div role="radiogroup" aria-label="Difficulty" className="flex rounded-full bg-ink/40 p-0.5 ring-1 ring-line">
            {QUEST_LEVELS.map((option) => (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={level === option}
                onClick={() => setLevel(option)}
                className={clsx('h-8 rounded-full px-3 text-xs transition-colors', level === option ? 'bg-panel-raised font-semibold text-text shadow-sm' : 'text-text-dim hover:text-text')}
                title={`${optionOf(quest, option).text} · ${optionOf(quest, option).minutes} min`}
              >
                {QUEST_LEVEL_LABEL[option]}
              </button>
            ))}
          </div>
          <div className="ml-auto flex items-center gap-2">
            {!started ? (
              <button type="button" disabled={busy} onClick={() => void set('STARTED')} className="h-9 rounded-full px-3 text-[13px] text-text-dim hover:text-text">
                I started
              </button>
            ) : (
              <span className="text-xs text-text-faint">Started — lovely</span>
            )}
            <button type="button" disabled={busy} onClick={() => void set('DONE')} className={clsx('inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[13px] font-semibold text-ink transition-transform active:scale-[0.97]', main && 'h-10 px-5')} style={{ background: tone(region.tone) }}>
              <Check size={14} strokeWidth={3} /> Done
            </button>
          </div>
        </div>
      ) : null}
    </article>
  );
}
