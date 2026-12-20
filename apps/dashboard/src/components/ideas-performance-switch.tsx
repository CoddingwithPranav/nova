'use client';

import Link from 'next/link';
import clsx from 'clsx';
import { Lightbulb, TrendingUp } from 'lucide-react';

/**
 * Ideas and Performance are one destination now (research → review it → see
 * how it did), reached through this pair instead of two sidebar entries —
 * it sits in the top-right corner of both pages' headers, beside each
 * page's own controls (Refresh/Clear data on Performance, Topics/New idea
 * on Ideas).
 */
export function IdeasPerformanceSwitch({ active }: { active: 'ideas' | 'social' }) {
  return (
    <div className="flex overflow-hidden rounded-2xl border border-line-bright/50">
      <Link
        href="/ideas"
        title="Ideas"
        aria-current={active === 'ideas'}
        className={clsx(
          'flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] transition-colors',
          active === 'ideas' ? 'bg-signal/15 text-signal' : 'text-text-dim hover:text-text',
        )}
      >
        <Lightbulb className="size-3.5" /> Ideas
      </Link>
      <Link
        href="/social"
        title="Social"
        aria-current={active === 'social'}
        className={clsx(
          'flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] transition-colors',
          active === 'social' ? 'bg-signal/15 text-signal' : 'text-text-dim hover:text-text',
        )}
      >
        <TrendingUp className="size-3.5" /> Social
      </Link>
    </div>
  );
}
