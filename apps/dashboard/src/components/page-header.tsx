'use client';

import type { ReactNode } from 'react';
import clsx from 'clsx';
import { usePublishTitle } from './page-title';
import { useSidebarVisible } from '@/lib/sidebar-pref';

/**
 * A page's title and its controls. `eyebrow` is accepted and not drawn: a
 * label above a heading is noise the heading does not need (Impeccable's
 * craft floor), and the rail or the top bar already says where you are.
 *
 * Below the large breakpoint the title moves into the top bar, as the phone's
 * header carries it, and only the controls stay here.
 */
export function PageHeader({
  eyebrow: _eyebrow,
  title,
  children,
}: {
  eyebrow: string;
  title: string;
  children?: ReactNode;
}) {
  usePublishTitle(title);
  // The title sits in the top bar wherever the top bar is drawn: below lg, and
  // at every width while the rail is off.
  const inBar = !useSidebarVisible();
  return (
    <header
      className={clsx(
        'flex flex-wrap items-end justify-between gap-x-4 gap-y-3 lg:mb-6',
        children ? 'mb-4' : inBar ? 'sr-only' : 'max-lg:sr-only',
      )}
    >
      <div className={clsx('min-w-0', inBar ? 'sr-only' : 'max-lg:sr-only')}>
        <h1 className="font-display truncate text-[28px] font-bold leading-tight tracking-tight text-text">{title}</h1>
      </div>
      {children ? <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{children}</div> : null}
    </header>
  );
}
