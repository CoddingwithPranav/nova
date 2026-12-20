'use client';

import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { usePathname, useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Archive, Bell, CalendarDays, ChartColumn, ChevronDown, FolderKanban, Inbox, LayoutGrid, Plus, Search, SquareKanban, UserCheck } from 'lucide-react';
import { wb } from '@/lib/workboard-api';
import { formatRelativeTime } from '@/lib/format';
import { usePublishTitle } from '../page-title';
import { useSidebarVisible } from '@/lib/sidebar-pref';
import { CardDrawer } from './card-drawer';
import { TypeGlyph } from './atoms';
import { useQuickCapture } from './quick-capture';
import { useCardParam, useWbRefresh, useWorkboard } from './use-workboard';

/** The four places a new person needs; the rest wait under More so the first look is calm. */
const NAV = [
  { href: '/workboard', label: 'Home', icon: LayoutGrid },
  { href: '/workboard/my-work', label: 'My Work', icon: UserCheck },
  { href: '/workboard/inbox', label: 'Inbox', icon: Inbox },
  { href: '/workboard/projects', label: 'Projects', icon: FolderKanban },
];
const MORE = [
  { href: '/workboard/boards', label: 'All boards', icon: SquareKanban },
  { href: '/workboard/calendar', label: 'Calendar', icon: CalendarDays },
  { href: '/workboard/reports', label: 'Reports', icon: ChartColumn },
  { href: '/workboard/archived', label: 'Archived', icon: Archive },
];

/**
 * Workboard's frame: its own navigation across the top, search, the bell and
 * the create button, and the card drawer — which every page shares, because
 * a card opened from anywhere is the same card.
 */
export function WbShell({ children }: { children: ReactNode }) {
  usePublishTitle('Workboard');
  const rail = useSidebarVisible();
  const pathname = usePathname();
  const lab = useWorkboard();
  const capture = useQuickCapture();
  const inbox = useQuery({ queryKey: ['wb', 'inbox-count'], queryFn: () => wb.cards({ inbox: true }), staleTime: 15_000 });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {/* The top bar carries the title unless the rail is on (PageHeader's rule). */}
        {rail ? <h1 className="font-display mr-2 text-[26px] font-bold tracking-tight text-text max-lg:hidden">Workboard</h1> : null}
        <nav aria-label="Workboard" className="glass flex max-w-full flex-wrap items-center gap-0.5 rounded-full p-1">
          {NAV.map(({ href, label, icon: Icon }) => {
            const active = href === '/workboard' ? pathname === href : pathname.startsWith(href) || (href === '/workboard/projects' && pathname.startsWith('/workboard/p/'));
            const count = href === '/workboard/inbox' ? (inbox.data?.length ?? 0) : 0;
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? 'page' : undefined}
                className={clsx(
                  'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] transition-colors',
                  active ? 'bg-panel-raised font-semibold text-text shadow-[0_1px_0_color-mix(in_oklab,var(--color-text)_8%,transparent)_inset]' : 'text-text-dim hover:text-text',
                )}
              >
                <Icon size={14} strokeWidth={1.75} className={active ? 'text-signal' : undefined} />
                {label}
                {count ? <span className="tabular rounded-full bg-signal/20 px-1.5 text-[10px] font-semibold text-signal">{count}</span> : null}
              </Link>
            );
          })}
          <MoreMenu pathname={pathname} />
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <GlobalSearch />
          <Notifications unread={lab.data?.unreadNotifications ?? 0} />
          <button type="button" onClick={() => capture()} title="New card (C)" className="inline-flex h-9 items-center gap-1.5 rounded-full bg-signal px-4 text-[13px] font-semibold text-ink shadow-[0_4px_14px_-4px_color-mix(in_oklab,var(--color-signal)_60%,transparent)] hover:bg-signal/90">
            <Plus size={15} /> New
          </button>
        </div>
      </div>
      {lab.error ? <p className="text-sm text-state-failed">{lab.error.message}</p> : null}
      {children}
      <Suspense fallback={null}>
        <Drawer />
      </Suspense>
    </div>
  );
}

function MoreMenu({ pathname }: { pathname: string }) {
  const [open, setOpen] = useState(false);
  const current = MORE.find((item) => pathname.startsWith(item.href));
  return (
    <div className="relative" onMouseLeave={() => setOpen(false)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        className={clsx('inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] transition-colors', current ? 'bg-panel-raised font-semibold text-text' : 'text-text-dim hover:text-text')}
      >
        {current ? <current.icon size={14} className="text-signal" /> : null}
        {current?.label ?? 'More'}
        <ChevronDown size={13} className="text-text-faint" />
      </button>
      {open ? (
        <div className="glass absolute left-0 top-full z-30 w-48 rounded-2xl p-1.5">
          {MORE.map(({ href, label, icon: Icon }) => (
            <Link key={href} href={href} onClick={() => setOpen(false)} className="flex items-center gap-2 rounded-xl px-3 py-2 text-[13px] text-text-dim hover:bg-panel hover:text-text">
              <Icon size={14} /> {label}
            </Link>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Drawer() {
  const [card, setCard] = useCardParam();
  if (!card) return null;
  return <CardDrawer key={card} idOrKey={card} onClose={() => setCard(null)} onOpen={(key) => setCard(key)} />;
}

function GlobalSearch() {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const [, setCard] = useCardParam();
  const results = useQuery({ queryKey: ['wb', 'search', q], queryFn: () => wb.search(q), enabled: q.trim().length > 1 });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (event.key !== '/' || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      // A page with its own filter box takes the slash first.
      const local = document.querySelector<HTMLInputElement>('[data-wb-search]');
      event.preventDefault();
      if (local) local.focus();
      else {
        setOpen(true);
        requestAnimationFrame(() => input.current?.focus());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="relative">
      <label className={clsx('flex h-9 items-center gap-2 rounded-full border border-line bg-panel px-3 transition-[width] focus-within:border-signal/60', open ? 'w-72' : 'w-40')}>
        <Search size={14} className="text-text-faint" />
        <input
          ref={input}
          value={q}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onChange={(event) => setQ(event.target.value)}
          placeholder="Search everything"
          className="min-w-0 flex-1 bg-transparent text-[13px] text-text outline-none placeholder:text-text-faint"
        />
      </label>
      {open && q.trim().length > 1 ? (
        <div className="glass absolute right-0 z-30 mt-1 w-96 max-w-[90vw] overflow-hidden rounded-2xl p-1.5">
          {results.data?.projects.map((project) => (
            <button key={project.id} type="button" onMouseDown={() => router.push(`/workboard/p/${project.key}`)} className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-panel">
              <FolderKanban size={14} className="text-text-faint" />
              <span className="text-[13px] text-text">{project.name}</span>
              <span className="tabular ml-auto text-[11px] text-text-faint">{project.key}</span>
            </button>
          ))}
          {results.data?.cards.map((card) => (
            <button key={card.id} type="button" onMouseDown={() => setCard(card.key ?? card.id)} className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-panel">
              <TypeGlyph type={card.type} size={13} />
              <span className="tabular w-14 shrink-0 text-[11px] text-text-faint">{card.key ?? 'Inbox'}</span>
              <span className="truncate text-[13px] text-text">{card.title}</span>
            </button>
          ))}
          {results.data && !results.data.cards.length && !results.data.projects.length ? <p className="px-3 py-4 text-center text-xs text-text-faint">Nothing matches “{q}”.</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function Notifications({ unread }: { unread: number }) {
  const [open, setOpen] = useState(false);
  const refresh = useWbRefresh();
  const lab = useWorkboard();
  const [, setCard] = useCardParam();
  const list = useQuery({ queryKey: ['wb', 'notifications'], queryFn: wb.notifications, enabled: open });
  return (
    <div className="relative">
      <button type="button" aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`} onClick={() => setOpen((was) => !was)} className="glass relative flex size-9 items-center justify-center rounded-full text-text-dim hover:text-text">
        <Bell size={15} />
        {unread ? <span className="tabular absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-signal px-1 text-[9px] font-bold text-ink">{unread}</span> : null}
      </button>
      {open ? (
        <div className="glass absolute right-0 z-30 mt-1 w-80 overflow-hidden rounded-2xl">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <span className="text-[13px] font-semibold text-text">Notifications</span>
            <button type="button" onClick={() => void wb.markRead().then(() => (refresh(), list.refetch()))} className="text-[11px] text-text-faint hover:text-signal">
              Mark all read
            </button>
          </div>
          <ul className="max-h-96 overflow-y-auto p-1">
            {(list.data ?? []).map((note) => (
              <li key={note.id}>
                <button
                  type="button"
                  onClick={() => {
                    if (note.cardKey ?? note.cardId) setCard(note.cardKey ?? note.cardId);
                    if (!note.readAt) void wb.markRead([note.id]).then(refresh);
                    setOpen(false);
                  }}
                  className={clsx('flex w-full gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-panel', !note.readAt && 'bg-signal/[0.06]')}
                >
                  {!note.readAt ? <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-signal" /> : <span className="w-1.5 shrink-0" />}
                  <span className="min-w-0 text-xs text-text-dim">
                    <span className="font-semibold text-text">{lab.users.get(note.actorId)?.name ?? 'Someone'}</span> {note.text}
                    <span className="block text-[11px] text-text-faint">{formatRelativeTime(note.createdAt)}</span>
                  </span>
                </button>
              </li>
            ))}
            {list.data?.length === 0 ? <li className="px-3 py-6 text-center text-xs text-text-faint">You are all caught up.</li> : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
