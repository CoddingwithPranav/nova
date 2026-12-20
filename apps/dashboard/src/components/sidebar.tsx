'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { Activity, ChevronLeft, ChevronsLeft, ChevronsRight, Grip, LogOut, Plus } from 'lucide-react';
import { useQuickCapture } from './wb/quick-capture';
import { signOut, useSession } from '@/lib/auth-client';
import { AnchoredCard, AppDrawer, isActive, useMenuHover, useNavBadges, type MenuAnchor } from './app-drawer';
import { VitalsPanel } from './vitals-rail';
import { NAV } from './nav-items';
import { usePageTitle } from './page-title';

/** Where the Overview's conversation chip is drawn in the top bar. */
export const NOVA_TOPBAR_SLOT = 'nova-topbar-slot';
import { useSidebarVisible } from '@/lib/sidebar-pref';

/** Namespaced with the resizable-panel sizes this dashboard already persists. */
const COLLAPSE_KEY = 'homelab.sidebar.collapsed';

export { NAV, type NavItem } from './nav-items';

/**
 * Rail width when expanded and when collapsed, and its own component width so
 * they cannot drift apart.
 */
const EXPANDED_WIDTH = 220;
const COLLAPSED_WIDTH = 68;

/**
 * The wide-screen rail, in the phone's glass: a floating panel inset from the
 * window's edges, each place an icon in a rounded-xl tile, the current one lit.
 * The grid button at the top opens the same tile drawer the narrow screen
 * uses, for when a person would rather see everything at once.
 */
export function Sidebar() {
  const pathname = usePathname();
  const { data: session } = useSession();
  const badges = useNavBadges();
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const closeDrawer = useCallback(() => setDrawer(false), []);
  const visible = useSidebarVisible();
  const gridRef = useRef<HTMLButtonElement>(null);
  const anchor = useMemo<MenuAnchor>(() => ({ ref: gridRef, align: 'start' }), []);
  const hover = useMenuHover(setDrawer);

  // Restored after mount, not during render: reading localStorage while
  // rendering makes the server and client markup disagree, which Next treats
  // as a hydration error.
  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(COLLAPSE_KEY) === '1');
    } catch {
      // Private mode, or site data blocked. Expanded is a fine default.
    }
  }, []);

  const toggle = () => {
    setCollapsed((was) => {
      const next = !was;
      try {
        window.localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
      } catch {
        // Not worth failing a toggle over.
      }
      return next;
    });
  };

  // Off (the default): the top bar's grid button is the navigation, as on the phone.
  if (!visible) return null;

  return (
    <>
      <nav
        style={{ width: collapsed ? COLLAPSED_WIDTH : EXPANDED_WIDTH }}
        className="glass m-3 mr-0 hidden shrink-0 flex-col overflow-hidden rounded-[22px] transition-[width] duration-150 lg:flex"
      >
        <div className={clsx('flex items-center gap-2 py-4', collapsed ? 'flex-col px-2' : 'px-4')}>
          <button
            ref={gridRef}
            type="button"
            onClick={(event) => setDrawer((was) => ((event.nativeEvent as PointerEvent).pointerType === 'mouse' ? true : !was))}
            {...hover}
            aria-label="Every place in the lab"
            aria-expanded={drawer}
            title="Every place in the lab"
            className="flex size-9 shrink-0 items-center justify-center rounded-full bg-panel text-text-dim transition-colors hover:text-signal"
          >
            <Grip size={16} strokeWidth={1.75} />
          </button>
          <MachineButton className="size-9 bg-panel text-text-dim" iconSize={16} />
          {collapsed ? null : <CaptureButton className="size-9 bg-panel text-text-dim" iconSize={16} />}
          {collapsed ? null : (
            <div className="min-w-0 flex-1">
              <div className="font-display truncate text-[15px] font-bold tracking-tight text-text">Home Lab</div>
              <div className="truncate text-[11px] text-text-faint">{session?.user.email ?? ''}</div>
            </div>
          )}
        </div>

        <ul className="flex-1 space-y-1 overflow-y-auto px-2 pb-2">
          {NAV.map(({ href, label, icon: Icon }) => {
            const active = isActive(pathname, href);
            const badge = badges[href] ?? 0;
            return (
              <li key={href}>
                <Link
                  href={href}
                  aria-current={active ? 'page' : undefined}
                  title={collapsed ? label : undefined}
                  className={clsx(
                    'relative flex items-center gap-3 rounded-2xl px-3 py-2 text-sm transition-colors',
                    collapsed && 'justify-center px-0',
                    active ? 'bg-signal/12 text-text' : 'text-text-dim hover:bg-panel hover:text-text',
                  )}
                >
                  <Icon size={17} strokeWidth={1.75} className={active ? 'text-signal' : undefined} />
                  {collapsed ? null : <span className="truncate">{label}</span>}
                  {badge > 0 ? (
                    <span
                      className={clsx(
                        'tabular rounded-full px-1.5 text-[10px] font-medium leading-4 text-ink',
                        href === '/runs' ? 'bg-state-failed' : 'bg-signal',
                        collapsed ? 'absolute right-1.5 top-0.5' : 'ml-auto',
                      )}
                      aria-label={`${badge} waiting`}
                    >
                      {badge > 99 ? '99+' : badge}
                    </span>
                  ) : null}
                </Link>
              </li>
            );
          })}
        </ul>

        <div className={clsx('flex items-center gap-1 border-t border-line/60 p-2', collapsed ? 'flex-col' : 'justify-between')}>
          <button
            type="button"
            onClick={() => void signOut().then(() => window.location.assign('/sign-in'))}
            title="Sign out"
            className="flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-[11px] text-text-faint transition-colors hover:text-state-failed"
          >
            <LogOut size={14} strokeWidth={1.75} />
            {collapsed ? null : 'Sign out'}
          </button>
          <button
            type="button"
            onClick={toggle}
            aria-label={collapsed ? 'Expand the rail' : 'Collapse the rail'}
            title={collapsed ? 'Expand the rail' : 'Collapse the rail'}
            className="grid size-8 shrink-0 place-items-center rounded-full text-text-faint transition-colors hover:bg-panel hover:text-text"
          >
            {collapsed ? <ChevronsRight size={15} strokeWidth={1.75} /> : <ChevronsLeft size={15} strokeWidth={1.75} />}
          </button>
        </div>
      </nav>
      <AppDrawer open={drawer} onClose={closeDrawer} anchor={anchor} hover={hover} />
    </>
  );
}

/**
 * Below the large breakpoint — and at every width while the rail is switched
 * off (Settings → Appearance, off by default): the phone's header
 * (`apps/mobile/src/components/layout/Header.tsx`, `back menu`) — back on the
 * left, the screen's title, then Nova and the grid that opens every place as
 * tiles. Back from a place goes home, as the phone's stack is always home →
 * screen; back from a record goes to the place it belongs to. Home itself has
 * no back and no title: the greeting under the orb is its title.
 */
export function MobileNav() {
  const pathname = usePathname();
  const router = useRouter();
  const badges = useNavBadges();
  const published = usePageTitle();
  const rail = useSidebarVisible();
  const [drawer, setDrawer] = useState(false);
  const closeDrawer = useCallback(() => setDrawer(false), []);
  const gridRef = useRef<HTMLButtonElement>(null);
  const anchor = useMemo<MenuAnchor>(() => ({ ref: gridRef, align: 'end' }), []);
  const hover = useMenuHover(setDrawer);
  const place = NAV.find((item) => item.href !== '/' && isActive(pathname, item.href));
  const home = pathname === '/';
  const nested = !!place && pathname !== place.href;
  const title = published ?? place?.label ?? '';
  const waiting = Object.values(badges).reduce((sum, count) => sum + count, 0);

  const back = () => {
    if (nested && window.history.length > 1) router.back();
    else router.push(nested && place ? place.href : '/');
  };

  return (
    <>
      <nav className={clsx('flex items-center gap-1 px-2 pb-1 pt-[max(0.5rem,env(safe-area-inset-top))] lg:px-4 lg:pt-3', rail && 'lg:hidden')}>
        {home ? null : (
          <button
            type="button"
            onClick={back}
            aria-label={nested && place ? `Back to ${place.label}` : 'Home'}
            className="glass flex size-11 shrink-0 items-center justify-center rounded-full text-text"
          >
            <ChevronLeft size={20} strokeWidth={1.75} />
          </button>
        )}
        <div className="min-w-0 flex-1 px-2">
          {/* On the Overview, Nova's conversation chip renders here, beside
              the Machine button (`NovaHome` portals it in). The slot is always
              mounted, only hidden elsewhere: unmounting it while the portal
              still lived inside crashed navigation ("removeChild … not a
              child of this node"). */}
          <div id={NOVA_TOPBAR_SLOT} className={clsx('relative min-w-0 items-center gap-2', home ? 'flex' : 'hidden')} />
          {home ? null : (
            <div className={clsx('font-display truncate font-bold tracking-tight text-text', nested ? 'text-[17px]' : 'text-[22px] leading-7')}>
              {title}
            </div>
          )}
        </div>
        {/* The machine sits beside the menu on every page (operator, 2026-11-01),
            not only on the Overview: a lab that is struggling is worth seeing
            from wherever you are. */}
        <CaptureButton className="glass size-11 text-text" iconSize={18} />
        <MachineButton className="glass size-11 text-text" iconSize={18} />
        <button
          ref={gridRef}
          type="button"
          onClick={(event) => setDrawer((was) => ((event.nativeEvent as PointerEvent).pointerType === 'mouse' ? true : !was))}
          {...hover}
          aria-expanded={drawer}
          aria-label="All of the lab"
          className="glass relative mr-1 flex size-11 shrink-0 items-center justify-center rounded-full text-text"
        >
          <Grip size={18} strokeWidth={1.75} />
          {waiting > 0 ? <span className="absolute right-1 top-1 size-2 rounded-full bg-signal" aria-hidden /> : null}
        </button>
      </nav>
      <AppDrawer open={drawer} onClose={closeDrawer} anchor={anchor} hover={hover} />
    </>
  );
}

/** Quick Capture from anywhere — the same as pressing C (Workboard). */
function CaptureButton({ className, iconSize }: { className: string; iconSize: number }) {
  const capture = useQuickCapture();
  return (
    <button type="button" onClick={() => capture()} aria-label="Quick capture (C)" title="Quick capture (C)" className={clsx('flex shrink-0 items-center justify-center rounded-full transition-colors hover:text-signal', className)}>
      <Plus size={iconSize} strokeWidth={1.75} />
    </button>
  );
}

/**
 * The machine card — CPU, memory, GPU or a deploy, disk — opened by hovering
 * (or tapping) the gauge beside the menu button, on every page.
 */
function MachineButton({ className, iconSize }: { className: string; iconSize: number }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useRef<HTMLButtonElement>(null);
  const anchor = useMemo<MenuAnchor>(() => ({ ref, align: 'end' }), []);
  const hover = useMenuHover(setOpen);
  return (
    <>
      <button
        ref={ref}
        type="button"
        onClick={(event) => setOpen((was) => ((event.nativeEvent as PointerEvent).pointerType === 'mouse' ? true : !was))}
        {...hover}
        aria-expanded={open}
        aria-label="Machine — CPU, memory and disk"
        title="Machine"
        className={clsx('flex shrink-0 items-center justify-center rounded-full transition-colors hover:text-signal', className)}
      >
        <Activity size={iconSize} strokeWidth={1.75} />
      </button>
      <AnchoredCard open={open} onClose={close} anchor={anchor} hover={hover} label="Machine">
        <VitalsPanel />
      </AnchoredCard>
    </>
  );
}
