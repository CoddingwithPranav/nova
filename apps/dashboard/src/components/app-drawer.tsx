'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { LogOut } from 'lucide-react';
import { signOut, useSession } from '@/lib/auth-client';
import { api } from '@/lib/api';
import { NAV, type NavItem } from './nav-items';

/** Where the menu hangs from, and which of its edges lines up with the trigger's. */
export interface MenuAnchor {
  ref: RefObject<HTMLElement | null>;
  /** `end` lines the menu's right edge up with the trigger's, so it opens leftward. */
  align: 'start' | 'end';
}

/**
 * Every place in the lab as a grid of glass tiles — the phone's app drawer
 * (`apps/mobile/src/app/drawer.tsx`) as a card that pops out of the button
 * that opened it, the way a hover card does, rather than a sheet over the
 * whole page. A mouse opens it by resting on the button (`useMenuHover`); a
 * click or a tap opens it too. Escape, a click outside and navigating close it.
 * A tile carries a count when something there is waiting.
 */
export function AppDrawer({
  open,
  onClose,
  anchor,
  hover,
}: {
  open: boolean;
  onClose: () => void;
  anchor: MenuAnchor;
  /** Pointer handlers that keep a hover-opened menu open while the mouse is on it. */
  hover?: { onPointerEnter: (event: ReactPointerEvent) => void; onPointerLeave: (event: ReactPointerEvent) => void };
}) {
  const pathname = usePathname();
  const { data: session } = useSession();
  const badges = useNavBadges();
  const stats = useQuery({ queryKey: ['runs', 'stats'], queryFn: () => api.runs.stats(), refetchInterval: 60_000 });
  const live = (stats.data?.['RUNNING'] ?? 0) + (stats.data?.['QUEUED'] ?? 0);
  const failed = stats.data?.['FAILED'] ?? 0;
  const total = live + (stats.data?.['COMPLETED'] ?? 0) + failed;

  return (
    <AnchoredCard open={open} onClose={onClose} anchor={anchor} hover={hover} label="Every place in the lab">
      <div className="flex items-baseline justify-between gap-3 px-1">
        <span className="font-display text-[17px] font-semibold text-text">Nova</span>
        <span className="truncate text-[11px] text-text-faint">Everything in the lab</span>
      </div>

      <ul className="mt-3 grid grid-cols-4 gap-x-1 gap-y-3">
        {NAV.map((item) => (
          <li key={item.href}>
            <Tile item={item} active={isActive(pathname, item.href)} badge={badges[item.href] ?? 0} />
          </li>
        ))}
      </ul>

      {/* The phone drawer's one readout: how the lab's runs stand. */}
      <div className="panel mt-4 space-y-2 px-3.5 py-3">
        <div className="flex items-center justify-between text-xs">
          <span className="text-text-dim">Workflow runs</span>
          <span className={clsx('tabular', failed > 0 ? 'text-state-failed' : 'text-state-completed')}>
            {stats.data ? `${live} live · ${failed} failed` : '…'}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-text/8">
          <div
            className={clsx('h-full rounded-full', failed > 0 ? 'bg-state-failed' : 'bg-signal')}
            style={{ width: `${total > 0 ? Math.max(4, ((live + failed) / total) * 100) : 0}%` }}
          />
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between gap-3 px-1 text-[11px] text-text-dim">
        <span className="truncate">{session?.user.email ?? ''}</span>
        <button
          type="button"
          onClick={() => void signOut().then(() => window.location.assign('/sign-in'))}
          className="flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 transition-colors hover:text-state-failed"
        >
          <LogOut className="size-3.5" /> Sign out
        </button>
      </div>
    </AnchoredCard>
  );
}

/**
 * A card that pops out of the button that opened it — the apps menu and the
 * Overview's machine card. It hangs under its trigger, lined up with the
 * trigger's start or end edge, on the theme's solid ink; Escape, a press
 * outside both, and navigating close it.
 */
export function AnchoredCard({
  open,
  onClose,
  anchor,
  hover,
  label,
  className,
  children,
}: {
  open: boolean;
  onClose: () => void;
  anchor: MenuAnchor;
  hover?: { onPointerEnter: (event: ReactPointerEvent) => void; onPointerLeave: (event: ReactPointerEvent) => void } | undefined;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const panelRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ top: number; left?: number; right?: number } | null>(null);

  // Hang it under the trigger, re-measured whenever the window changes.
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const box = anchor.ref.current?.getBoundingClientRect();
      if (!box) return;
      const top = box.bottom + 8;
      // The card's own width (the class below: 23rem, or the window less its
      // margins), so it can be kept inside the window whichever edge it hangs
      // from — lined up with a button near the far side, it ran off the screen.
      const margin = 12;
      const width = Math.min(368, window.innerWidth - margin * 2);
      const wanted = anchor.align === 'end' ? box.right - width : box.left;
      const left = Math.min(Math.max(margin, wanted), window.innerWidth - width - margin);
      setPlace({ top, left });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open, anchor]);

  // Escape and a press outside both the card and its trigger close it.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || anchor.ref.current?.contains(target)) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open, onClose, anchor]);

  // Navigating closes it.
  useEffect(() => onClose(), [pathname, onClose]);

  if (!open || !place) return null;

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={label}
      {...hover}
      style={{ top: place.top, left: place.left, right: place.right }}
      className={clsx(
        'fixed z-50 flex max-h-[calc(100dvh-5rem)] w-[min(23rem,calc(100vw-1.5rem))] flex-col overflow-y-auto rounded-[24px] border border-line-bright/60 bg-ink p-4',
        'shadow-[0_18px_48px_-12px_rgb(0_0_0/0.55)] transition-[opacity,transform] duration-150 ease-out starting:scale-95 starting:opacity-0',
        anchor.align === 'end' ? 'origin-top-right' : 'origin-top-left',
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * Hover-card behaviour for the menu's trigger: a mouse resting on it opens
 * the menu after 10 ms, and leaving both the trigger and the card closes it
 * after 100 ms — the gap lets the pointer cross from one to the other. Touch
 * and pen ignore it and use the click.
 */
export function useMenuHover(setOpen: (open: boolean) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const schedule = (open: boolean, delay: number) => (event: ReactPointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(open), delay);
  };
  return { onPointerEnter: schedule(true, 10), onPointerLeave: schedule(false, 100) };
}

function Tile({ item, active, badge }: { item: NavItem; active: boolean; badge: number }) {
  const Icon = item.icon;
  return (
    <Link href={item.href} aria-current={active ? 'page' : undefined} className="group flex flex-col items-center gap-1.5 text-center">
      <span
        className={clsx(
          'panel relative flex size-14 items-center justify-center rounded-[18px] transition-[transform,border-color,background-color] duration-150 group-hover:border-signal group-active:scale-[0.94] group-active:bg-signal/16',
          active && 'border-signal bg-signal/16',
        )}
      >
        <Icon className={clsx('size-6', active ? 'text-signal' : 'text-text')} strokeWidth={1.6} />
        {badge > 0 ? (
          <span
            className={clsx(
              'tabular absolute -right-1.5 -top-1.5 min-w-5 rounded-full px-1.5 text-center text-[10px] font-medium leading-5',
              item.href === '/runs' ? 'bg-state-failed text-ink' : 'bg-signal text-ink',
            )}
          >
            {badge > 99 ? '99+' : badge}
          </span>
        ) : null}
      </span>
      <span className={clsx('max-w-full truncate text-[11px] font-medium', active ? 'text-text' : 'text-text-dim group-hover:text-text')}>{item.label}</span>
    </Link>
  );
}

export function isActive(pathname: string, href: string): boolean {
  return href === '/' ? pathname === '/' : pathname.startsWith(href);
}

/** What is waiting behind each place: unread notifications, reviews to give, runs that failed. */
export function useNavBadges(): Record<string, number> {
  const notifications = useQuery({ queryKey: ['notifications'], queryFn: () => api.notifications.list(), refetchInterval: 60_000 });
  const approvals = useQuery({ queryKey: ['approvals'], queryFn: () => api.approvals.list(), refetchInterval: 60_000 });
  const runs = useQuery({ queryKey: ['runs', 'stats'], queryFn: () => api.runs.stats(), refetchInterval: 60_000 });
  return {
    '/notifications': notifications.data?.unread ?? 0,
    '/approvals': Array.isArray(approvals.data) ? approvals.data.length : 0,
    '/runs': runs.data?.['FAILED'] ?? 0,
  };
}
