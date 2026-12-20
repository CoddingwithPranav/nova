'use client';

import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Bell, ExternalLink, RotateCw } from 'lucide-react';
import { PLATFORMS, type NotificationDto, type SocialPlatform } from '@homelab/shared';
import { api } from '@/lib/api';
import { formatRelativeTime } from '@/lib/format';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { PlatformMark } from '@/components/performance/platform';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * What the lab told you: each video it published, with the channel's picture,
 * the post's name and a link to it (operator, 2026-10-18). Opening the page
 * marks everything seen.
 */
export default function NotificationsPage() {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ['notifications'], queryFn: () => api.notifications.list(), refetchInterval: 30_000 });
  const unread = list.data?.unread ?? 0;

  useEffect(() => {
    if (unread === 0) return;
    void api.notifications.read().then(() => queryClient.invalidateQueries({ queryKey: ['notifications'] }));
  }, [unread, queryClient]);

  return (
    <>
      <PageHeader eyebrow="Lab" title="Notifications" />
      {list.isPending ? (
        <NotificationsLoading />
      ) : list.isError && !list.data ? (
        // A failed first read is not "nothing yet" — saying so would hide an
        // outage behind the empty state.
        <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border border-state-failed/40 bg-panel px-4 py-3">
          <p className="min-w-0 text-sm text-text">
            Couldn’t load notifications.
            <span className="block truncate text-xs text-text-dim">{list.error instanceof Error ? list.error.message : 'The request failed.'}</span>
          </p>
          <button
            type="button"
            onClick={() => void list.refetch()}
            disabled={list.isFetching}
            className="flex shrink-0 items-center gap-1.5 rounded-lg border border-line-bright/50 px-2.5 py-1.5 text-xs text-text-dim transition-colors hover:bg-panel-raised/70 hover:text-text disabled:opacity-60"
          >
            <RotateCw className={clsx('size-3.5', list.isFetching && 'animate-spin')} aria-hidden />
            Try again
          </button>
        </div>
      ) : list.data && list.data.notifications.length > 0 ? (
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line-bright/50 bg-panel">
          {list.data.notifications.map((item) => (
            <NotificationRow key={item.id} item={item} />
          ))}
        </ul>
      ) : (
        <EmptyState icon={<Bell className="size-5" />} message="Nothing yet. Every video the lab publishes shows up here, with its link." />
      )}
    </>
  );
}

/** Rows shaped like the real ones — picture, title, line, time, Open — so nothing jumps when they land. */
function NotificationsLoading() {
  return (
    <div role="status" aria-busy="true">
      <span className="sr-only">Loading notifications</span>
      <ul aria-hidden className="divide-y divide-line overflow-hidden rounded-2xl border border-line-bright/50 bg-panel">
        {['w-2/3', 'w-1/2', 'w-3/4', 'w-2/5', 'w-3/5', 'w-1/2'].map((width, index) => (
          <li key={index} className="flex items-center gap-3 px-4 py-3">
            <Skeleton className="size-10 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className={clsx('h-3.5 rounded-md', width)} />
              <Skeleton className="h-3 w-1/3 rounded-md" />
              <Skeleton className="h-2.5 w-14 rounded-md" />
            </div>
            <Skeleton className="h-7 w-16 shrink-0 rounded-lg" />
          </li>
        ))}
      </ul>
    </div>
  );
}

function NotificationRow({ item }: { item: NotificationDto }) {
  const platform = item.platform && item.platform in PLATFORMS ? (item.platform as SocialPlatform) : null;
  return (
    <li className={clsx('flex items-center gap-3 px-4 py-3', !item.readAt && 'bg-panel-raised')}>
      {item.imageUrl ? (
        <img src={item.imageUrl} alt="" referrerPolicy="no-referrer" className="size-10 shrink-0 rounded-full border border-line-bright/50 object-cover" />
      ) : (
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full border border-line-bright/50 bg-ink">
          {platform ? <PlatformMark platform={platform} className="size-4" /> : <Bell className="size-4 text-text-faint" />}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm text-text">{item.title}</div>
        {item.body ? <div className="truncate text-xs text-text-dim">{item.body}</div> : null}
        <div className="text-[11px] text-text-faint">{formatRelativeTime(item.createdAt)}</div>
      </div>
      {item.url ? (
        <a
          href={item.url}
          target="_blank"
          rel="noreferrer"
          className="flex shrink-0 items-center gap-1.5 rounded-lg border border-line-bright/50 px-2.5 py-1.5 text-xs text-text-dim transition-colors hover:bg-panel-raised/70 hover:text-text"
        >
          <ExternalLink className="size-3.5" aria-hidden />
          Open
        </a>
      ) : null}
    </li>
  );
}
