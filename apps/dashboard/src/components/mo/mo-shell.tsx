'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { usePathname } from 'next/navigation';
import { Briefcase, BookOpen, CalendarDays, ChartColumn, Flower2, Globe, MessageCircle, Palmtree, Pause, Sparkles, Sun, UserRound } from 'lucide-react';
import { usePublishTitle } from '../page-title';
import { useSidebarVisible } from '@/lib/sidebar-pref';
import { PauseChooseProvider, usePauseChoose } from './pause-choose';
import { QuickResetProvider, useQuickReset } from './quick-reset';
import { CelebrationProvider } from './use-momentum';

const NAV = [
  { href: '/momentum', label: 'Today', icon: Sun },
  { href: '/momentum/world', label: 'World', icon: Globe },
  { href: '/momentum/learn', label: 'Learn', icon: BookOpen },
  { href: '/momentum/mind', label: 'Mind', icon: Flower2 },
  { href: '/momentum/happiness', label: 'Happiness', icon: Palmtree },
  { href: '/momentum/career', label: 'Career', icon: Briefcase },
  { href: '/momentum/calendar', label: 'Calendar', icon: CalendarDays },
  { href: '/momentum/progress', label: 'Progress', icon: ChartColumn },
  { href: '/momentum/guide', label: 'Guide', icon: MessageCircle },
  { href: '/momentum/character', label: 'Character', icon: UserRound },
];

/** Momentum's frame: its places, and the two buttons that are always one tap away. */
export function MoShell({ children }: { children: ReactNode }) {
  return (
    <CelebrationProvider>
      <QuickResetProvider>
        <PauseChooseProvider>
          <Frame>{children}</Frame>
        </PauseChooseProvider>
      </QuickResetProvider>
    </CelebrationProvider>
  );
}

function Frame({ children }: { children: ReactNode }) {
  usePublishTitle('Momentum');
  const rail = useSidebarVisible();
  const pathname = usePathname();
  const reset = useQuickReset();
  const pause = usePauseChoose();
  const onboarding = pathname === '/momentum/start';
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {onboarding ? null : (
        <div className="flex flex-wrap items-center gap-2">
          {/* The top bar carries the title unless the rail is on (PageHeader's rule). */}
        {rail ? <h1 className="font-display mr-2 text-[26px] font-bold tracking-tight text-text max-lg:hidden">Momentum</h1> : null}
          <nav aria-label="Momentum" className="glass flex max-w-full items-center gap-0.5 overflow-x-auto rounded-full p-1 [scrollbar-width:none]">
            {NAV.map(({ href, label, icon: Icon }) => {
              const active = href === '/momentum' ? pathname === href : pathname.startsWith(href);
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? 'page' : undefined}
                  className={clsx('inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] transition-colors', active ? 'bg-panel-raised font-semibold text-text' : 'text-text-dim hover:text-text')}
                >
                  <Icon size={14} strokeWidth={1.75} className={active ? 'text-signal' : undefined} />
                  {label}
                </Link>
              );
            })}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <button type="button" onClick={pause} title="Pause & Choose" className="glass inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[13px] text-text-dim hover:text-text">
              <Pause size={14} /> Pause
            </button>
            <button type="button" onClick={() => reset()} className="glow-signal inline-flex h-9 items-center gap-1.5 rounded-full bg-signal px-4 text-[13px] font-semibold text-ink">
              <Sparkles size={15} /> Quick Reset
            </button>
          </div>
        </div>
      )}
      {children}
    </div>
  );
}
