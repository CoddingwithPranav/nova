'use client';

import { Suspense, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { RefreshCw, Search } from 'lucide-react';
import { PLATFORMS, type ChannelPerformance } from '@homelab/shared';
import { api } from '@/lib/api';
import { Segmented } from '@/components/ui/segmented';
import { formatRelativeTime } from '@/lib/format';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { useToast } from '@/components/ui/toast';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { ChannelGrid } from '@/components/performance/channels';
import { compact } from '@/components/performance/platform';
import { ProviderIcon } from '@/components/settings/provider-icon';
import { IdeasPerformanceSwitch } from '@/components/ideas-performance-switch';

/**
 * Social: every YouTube channel and Facebook Page the lab posts to, one
 * platform per tab, each a card with its own picture. A card opens that
 * channel's page (`/social/channel/[id]`), where its analytics, its daily
 * curve, its posts and the ways to change it live. This page used to be
 * Performance — charts, a ranked table and a posts list on one screen — and
 * was cut down to the list of channels (operator, 2026-10-30).
 *
 * Reads the posts the worker recorded and the numbers its stats Jobs gathered
 * (docs/adr/0024). "Refresh numbers" makes every post due; the numbers arrive
 * as those Jobs complete.
 */

const TABS = ['YOUTUBE', 'FACEBOOK'] as const;
type Tab = (typeof TABS)[number];
const PERIODS = [7, 28, 90, 365] as const;
const SORTS = [
  { id: 'views', label: 'Most viewed' },
  { id: 'followers', label: 'Most followed' },
  { id: 'gained', label: 'Fastest growing' },
  { id: 'name', label: 'Name' },
] as const;
type Sort = (typeof SORTS)[number]['id'];

export default function SocialPage() {
  return (
    <Suspense fallback={null}>
      <Social />
    </Suspense>
  );
}

function Social() {
  const params = useSearchParams();
  const router = useRouter();
  const queryClient = useQueryClient();
  const toast = useToast();

  const requested = params.get('platform');
  const tab: Tab = TABS.includes(requested as Tab) ? (requested as Tab) : 'YOUTUBE';
  const [days, setDays] = useState<(typeof PERIODS)[number]>(28);
  const [sort, setSort] = useState<Sort>('views');
  const [search, setSearch] = useState('');

  const channels = useQuery({
    queryKey: ['social', 'channels', days],
    queryFn: () => api.social.channels({ days }),
    refetchInterval: 60_000,
  });
  const overview = useQuery({ queryKey: ['social', 'overview', days], queryFn: () => api.social.overview(days) });

  const refresh = useMutation({
    mutationFn: api.social.refresh,
    onSuccess: ({ posts: count }) => {
      toast.success(count === 0 ? 'Nothing to refresh yet.' : `Refreshing ${count} ${count === 1 ? 'post' : 'posts'}. The numbers arrive as the stats jobs finish.`);
      setTimeout(() => void queryClient.invalidateQueries({ queryKey: ['social'] }), 90_000);
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const all = channels.data ?? [];
  const counts = useMemo(() => Object.fromEntries(TABS.map((platform) => [platform, all.filter((row) => row.platform === platform).length])) as Record<Tab, number>, [all]);
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return all
      .filter((row) => row.platform === tab)
      .filter((row) => !needle || row.label.toLowerCase().includes(needle) || (row.handle ?? '').toLowerCase().includes(needle))
      .sort(sorter(sort));
  }, [all, tab, search, sort]);
  const totals = useMemo(() => {
    const rows = all.filter((row) => row.platform === tab);
    return {
      views: rows.reduce((sum, row) => sum + row.views, 0),
      gained: rows.some((row) => row.followersGained !== null) ? rows.reduce((sum, row) => sum + (row.followersGained ?? 0), 0) : null,
      posts: rows.reduce((sum, row) => sum + row.posts, 0),
    };
  }, [all, tab]);

  const selectTab = (next: Tab) => {
    setSearch('');
    router.replace(`/social?platform=${next}`, { scroll: false });
  };
  const period = days === 365 ? 'the last year' : `the last ${days} days`;

  return (
    <>
      <PageHeader eyebrow="Audience" title="Social">
        <IdeasPerformanceSwitch active="social" />
      </PageHeader>

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Segmented
          label="Platform"
          value={tab}
          onChange={selectTab}
          segments={TABS.map((platform) => ({
            id: platform,
            label: PLATFORMS[platform].label,
            count: counts[platform],
            icon: <ProviderIcon icon={platform.toLowerCase()} className="size-4 shrink-0" />,
          }))}
        />

        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            label="Period"
            size="sm"
            value={String(days) as `${(typeof PERIODS)[number]}`}
            onChange={(next) => setDays(Number(next) as (typeof PERIODS)[number])}
            segments={PERIODS.map((value) => ({ id: String(value) as `${(typeof PERIODS)[number]}`, label: value === 365 ? '1 year' : `${value} days` }))}
          />
          <Button onClick={() => refresh.mutate()} disabled={refresh.isPending} title="Read every post's numbers now">
            <RefreshCw className={clsx('size-3.5', refresh.isPending && 'animate-spin')} />
            Refresh numbers
          </Button>
        </div>
      </div>

      {channels.isPending ? (
        <p className="py-10 text-center text-xs text-text-faint">Loading channels…</p>
      ) : channels.isError ? (
        <section className="panel">
          <EmptyState message={channels.error instanceof Error ? channels.error.message : 'The lab did not answer.'} />
        </section>
      ) : counts[tab] === 0 ? (
        <section className="panel">
          <EmptyState
            message={`No ${PLATFORMS[tab].label} ${tab === 'YOUTUBE' ? 'channel' : 'Page'} is connected yet.`}
            action={
              <Link href="/settings?tab=gateway" className="text-signal hover:underline">
                Connect one in Settings
              </Link>
            }
          />
        </section>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-text-dim">
              {compact(totals.views)} {PLATFORMS[tab].viewsLabel.toLowerCase()} across {counts[tab]} {tab === 'YOUTUBE' ? 'channels' : 'Pages'} in {period}
              {totals.gained !== null ? `, ${totals.gained >= 0 ? '+' : '−'}${compact(Math.abs(totals.gained))} ${tab === 'YOUTUBE' ? 'subscribers' : 'followers'}` : ''}.
              {overview.data?.lastRefreshedAt ? <span className="text-text-faint"> Numbers read {formatRelativeTime(overview.data.lastRefreshedAt)}.</span> : null}
            </p>
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              {counts[tab] > 6 ? (
                <label className="relative min-w-0 flex-1 sm:w-56 sm:flex-none">
                  <span className="sr-only">Find a channel</span>
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-text-faint" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Find a channel"
                    className="w-full rounded-xl border border-line-bright/50 bg-panel py-1.5 pl-8 pr-2 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
                  />
                </label>
              ) : null}
              <label className="flex items-center gap-1.5 text-[11px] text-text-faint">
                Sort
                <select
                  value={sort}
                  onChange={(e) => setSort(e.target.value as Sort)}
                  className="rounded-xl border border-line-bright/50 bg-panel px-2 py-1.5 text-xs text-text focus:border-signal focus:outline-none"
                >
                  {SORTS.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {shown.length ? <ChannelGrid channels={shown} /> : <p className="py-10 text-center text-xs text-text-faint">No channel matches “{search}”.</p>}
        </>
      )}

      <div className="mt-8 flex justify-end">
        <ClearData />
      </div>
    </>
  );
}

function sorter(sort: Sort): (a: ChannelPerformance, b: ChannelPerformance) => number {
  switch (sort) {
    case 'name':
      return (a, b) => a.label.localeCompare(b.label);
    case 'followers':
      return (a, b) => (b.followers ?? -1) - (a.followers ?? -1);
    case 'gained':
      return (a, b) => (b.followersGained ?? -Infinity) - (a.followersGained ?? -Infinity);
    default:
      return (a, b) => b.views - a.views;
  }
}

/**
 * "Clear data": every post off this page and every reading deleted — views,
 * followers, earnings. Nothing on any platform is touched, and new posts show
 * up as usual. Typed confirmation, because it cannot be undone.
 */
function ClearData() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const clear = useMutation({
    mutationFn: api.social.clearPerformance,
    onSuccess: ({ posts, readings }) => {
      toast.success(`Cleared ${posts} ${posts === 1 ? 'post' : 'posts'} and ${readings} readings.`);
      setOpen(false);
      setTyped('');
      void queryClient.invalidateQueries({ queryKey: ['social'] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="text-[11px] text-text-faint hover:text-state-failed">
        Clear the lab's numbers
      </button>
      <Modal open={open} onClose={() => setOpen(false)} size="sm" title="Clear the lab's numbers?" subtitle="This cannot be undone.">
        <form
          className="space-y-3 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed === 'DELETE') clear.mutate();
          }}
        >
          <ul className="list-disc space-y-1 pl-4 text-xs text-text-dim">
            <li>Every post leaves the lab's history, with its views, likes and readings.</li>
            <li>Follower and earnings history for every channel is deleted.</li>
            <li>
              <b className="text-text">Nothing is deleted from YouTube or Facebook.</b> Your posts stay up, and new ones appear here as usual.
            </li>
          </ul>
          <label className="block space-y-1">
            <span className="text-xs text-text-dim">Type DELETE to confirm</span>
            <input
              autoFocus
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-xs text-text outline-none focus:border-state-failed"
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="danger" type="submit" disabled={typed !== 'DELETE' || clear.isPending}>
              {clear.isPending ? 'Clearing…' : 'Clear everything'}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
