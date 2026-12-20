'use client';

import clsx from 'clsx';
import { Sparkles } from 'lucide-react';
import type { ContentIdea } from '@homelab/shared';

/**
 * One idea, shown small enough that two fit side by side — the comparison
 * view `ImportReelDialog` opens with (and the only place this is used so
 * far). Not the full `IdeaDetail`: this is a glance to pick between two,
 * not the place to plan scenes.
 */
export function IdeaCompareCard({ label, idea, highlight = false }: { label: string; idea: ContentIdea; highlight?: boolean }) {
  return (
    <div className={clsx('panel space-y-2 p-3', highlight && 'border-signal-dim ring-1 ring-signal/30')}>
      <div className="flex items-center gap-1.5">
        {highlight ? <Sparkles className="h-3.5 w-3.5 text-signal" /> : null}
        <span className="eyebrow">{label}</span>
      </div>
      <h4 className="text-sm font-medium text-text">{idea.title}</h4>
      <p className="text-xs text-text-dim">{idea.hook}</p>
      {idea.story ? <p className="text-xs text-text-faint">{idea.story}</p> : null}
      {idea.styleBrief ? <p className="text-[10px] text-text-faint">Style: {idea.styleBrief}</p> : null}
    </div>
  );
}
