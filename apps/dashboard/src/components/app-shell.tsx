'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import clsx from 'clsx';
import { useSession } from '@/lib/auth-client';
import { LiveProvider } from './live-provider';
import { GestureHud } from './gestures/gesture-hud';
import { GestureProvider } from './gestures/gesture-provider';
import { GlobalGestures } from './gestures/global-gestures';
import { GestureFocus } from './gestures/gesture-focus';
import { NovaProvider } from './nova/nova-provider';
import { PageTitleProvider } from './page-title';
import { Welcome, setWelcomeSeen, useWelcomeSeen } from './welcome';
import { MobileNav, Sidebar } from './sidebar';
import { VitalsRail } from './vitals-rail';
import { QuickCaptureProvider } from './wb/quick-capture';

// `/remote-viewer` carries its own one-time ticket (the phone's sign-in viewer).
const PUBLIC_ROUTES = ['/sign-in', '/remote-viewer'];

/**
 * Routes whose content owns the whole viewport rather than sitting inside the
 * page padding.
 *
 * The workflow editor and a run's graph need an exact height to size a canvas
 * against, which padding and a scrolling main cannot give them. The jobs list
 * needs it for a different reason: its header must stay put while its rows
 * scroll under it, which is impossible from inside a scroll region it does not
 * control. Such a page supplies its own padding.
 */
const FULL_BLEED = [
  // The Overview: the hero, or Nova's workspace, each sized to the window.
  /^\/$/,
  /^\/automation\/[^/]+$/,
  /^\/runs\/[^/]+$/,
  /^\/jobs$/,
  // Logs, for the same reason as Jobs: its filters stay put over the lines.
  /^\/logs$/,
  // A two-pane chat that owns its own scroll.
  // The editor sizes its preview and timeline against the viewport.
  /^\/editor\/[^/]+$/,
  // A saved app runs at the whole height it is given.
  /^\/apps\/[^/]+$/,
];

/**
 * Full-bleed pages that still float inside the window's padding, in a glass
 * panel of their own, as every phone screen sits inside its margins. Jobs,
 * Logs and Nova lay out their own space.
 */
function isInset(pathname: string): boolean {
  return isFullBleed(pathname) && pathname !== '/' && pathname !== '/jobs' && pathname !== '/logs';
}

function isFullBleed(pathname: string): boolean {
  return FULL_BLEED.some((pattern) => pattern.test(pathname));
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { data: session, isPending } = useSession();
  const isPublic = PUBLIC_ROUTES.includes(pathname);

  useEffect(() => {
    if (!isPending && !session && !isPublic) router.replace('/sign-in');
  }, [isPending, session, isPublic, router]);

  if (isPublic) return <>{children}</>;

  if (isPending || !session) {
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <span className="eyebrow pulse">Connecting</span>
      </div>
    );
  }

  const fullBleed = isFullBleed(pathname);

  return (
    <LiveProvider>
      {/* Nova wraps the shell rather than living inside it: the mark in the
          vitals rail reads her state from any page, and the surface is a portal
          over everything, so a turn survives navigating away. */}
      <NovaProvider>
      <GestureProvider>
      {/* The roving focus wraps the page, because the items it steps through
          are the page's — and the bindings it installs must sit *under* the
          lab-wide ones below, so a thumbs-up confirms a gate before it opens
          whatever the hand happened to be on. */}
      <GestureFocus>
      <PageTitleProvider>
      {/* Quick Capture (Workboard) is lab-wide: C files a card from any page. */}
      <QuickCaptureProvider>
      {/* h-dvh, not min-h-dvh: the editor sizes its canvas against the space
          that is actually left, which requires a bounded parent. */}
      <div className="flex h-dvh">
        <Sidebar />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <MobileNav />
          <VitalsRail />
          <main
            className={clsx(
              'flex min-h-0 min-w-0 flex-1 flex-col',
              fullBleed
                ? clsx('overflow-hidden', isInset(pathname) && 'p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:p-3')
                : 'overflow-y-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-6',
            )}
          >
            {children}
          </main>
        </div>
      </div>

      </QuickCaptureProvider>
      </PageTitleProvider>

      <GlobalGestures />
      <GestureHud />
      <WelcomeOnce />
      </GestureFocus>
      </GestureProvider>
      </NovaProvider>
    </LiveProvider>
  );
}

/** The welcome, the first time this browser is signed in — and again from Settings → Appearance. */
function WelcomeOnce() {
  const seen = useWelcomeSeen();
  return seen ? null : <Welcome onDone={() => setWelcomeSeen(true)} />;
}
