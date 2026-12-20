'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArrowLeft, ExternalLink, Pencil, Sparkles } from 'lucide-react';
import { PLATFORMS, type ChannelMetric, type PostDto } from '@homelab/shared';
import { api } from '@/lib/api';
import { formatRelativeTime } from '@/lib/format';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { ChannelGrowthChart } from '@/components/performance/channel-growth-chart';
import { PostCard } from '@/components/performance/post-card';
import { PostDetailDialog } from '@/components/performance/post-detail';
import { ChannelProfileDialog } from '@/components/performance/channel-profile-dialog';
import { compact, PlatformMark } from '@/components/performance/platform';
import { ImportReelDialog } from '@/components/ideas/import-reel-dialog';

/**
 * One channel or Page, in full — the phone's channel screen
 * (`apps/mobile/src/app/channel/[id].tsx`) on the web: who it is, the
 * analytics YouTube Studio or Business Suite reports for it, its views and
 * followers day by day, its best and newest posts, and the two ways to change
 * it — a new idea from a reel, and its picture and details.
 */

const PERIODS = [7, 28, 90, 365] as const;

export default function ChannelPage() {
  const { id } = useParams<{ id: string }>();
  const [days, setDays] = useState<(typeof PERIODS)[number]>(28);
  const [open, setOpen] = useState<PostDto | null>(null);
  const [editing, setEditing] = useState(false);
  const [newIdea, setNewIdea] = useState(false);

  const detail = useQuery({ queryKey: ['social', 'channel', id, days], queryFn: () => api.social.channel(id, days) });
  const topic = useQuery({ queryKey: ['ideas', 'by-channel', id], queryFn: () => api.ideas.topicForChannel(id) });

  const data = detail.data;
  const channel = data?.channel;
  // Only a channel the lab drives through the gateway can be edited from here.
  const editable = Boolean(channel?.gatewayAccount) && (channel?.platform === 'YOUTUBE' || channel?.platform === 'FACEBOOK');

  return (
    <>
      <Link href="/social" className="mb-3 inline-flex items-center gap-1 text-[11px] text-text-dim hover:text-signal">
        <ArrowLeft className="size-3" /> Social
      </Link>
      <PageHeader eyebrow={channel ? PLATFORMS[channel.platform].label : 'Channel'} title={channel?.label ?? 'Channel'}>
        <div className="flex rounded-2xl border border-line-bright/50 bg-panel p-0.5">
          {PERIODS.map((period) => (
            <button
              key={period}
              type="button"
              onClick={() => setDays(period)}
              className={clsx(
                'rounded-full px-2.5 py-1 text-[11px] transition-colors',
                days === period ? 'bg-panel-raised text-text' : 'text-text-dim hover:text-text',
              )}
            >
              {period === 365 ? '1y' : `${period}d`}
            </button>
          ))}
        </div>
      </PageHeader>

      {detail.isError ? (
        <section className="panel">
          <EmptyState message={detail.error instanceof Error ? detail.error.message : 'The lab did not answer.'} />
        </section>
      ) : null}
      {detail.isPending ? <p className="text-xs text-text-faint">Loading…</p> : null}

      {channel && data ? (
        <div className="space-y-4">
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="panel flex flex-wrap items-center gap-4 p-4">
              {channel.avatarUrl ? (
                <img src={channel.avatarUrl} alt="" referrerPolicy="no-referrer" className="size-16 shrink-0 rounded-full border border-line-bright/50 object-cover" />
              ) : (
                <span className="flex size-16 shrink-0 items-center justify-center rounded-full border border-line-bright/50">
                  <PlatformMark platform={channel.platform} className="size-7" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate font-display text-base font-medium text-text">{channel.label}</div>
                {channel.handle ? <div className="truncate text-xs text-text-dim">{channel.handle}</div> : null}
                <div className="text-[11px] text-text-faint">
                  {[
                    channel.followers !== null ? `${compact(channel.followers)} ${channel.platform === 'YOUTUBE' ? 'subscribers' : 'followers'}` : null,
                    `${channel.posts} posts`,
                    channel.category,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              </div>
              {channel.url ? (
                <a
                  href={channel.url}
                  target="_blank"
                  rel="noreferrer"
                  className="flex shrink-0 items-center gap-1.5 rounded-lg border border-line-bright/50 px-2.5 py-1.5 text-[11px] text-text hover:border-signal"
                >
                  <ExternalLink className="size-3" /> Open on {PLATFORMS[channel.platform].label}
                </a>
              ) : null}
            </section>

            <section className="panel space-y-2 p-4">
              <h2 className="font-display text-sm font-medium text-text">Its idea</h2>
              {topic.data ? (
                <>
                  <p className="text-sm text-text">{topic.data.niche}</p>
                  {topic.data.previous?.length ? (
                    <p className="text-[11px] text-text-faint">
                      {topic.data.previous.length} earlier idea{topic.data.previous.length === 1 ? '' : 's'} · changed{' '}
                      {formatRelativeTime(topic.data.previous[0]!.changedAt)}
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="text-xs text-text-dim">{topic.isPending ? 'Reading…' : 'No automation posts to this channel.'}</p>
              )}
              <div className="flex flex-wrap gap-2 pt-1">
                {topic.data ? (
                  <Button variant="primary" onClick={() => setNewIdea(true)}>
                    <Sparkles className="size-3.5" /> New idea from a reel
                  </Button>
                ) : null}
                {editable ? (
                  <Button onClick={() => setEditing(true)}>
                    <Pencil className="size-3.5" /> Edit channel
                  </Button>
                ) : null}
              </div>
              {topic.data?.previous?.length ? (
                <details className="pt-1 text-[11px]">
                  <summary className="cursor-pointer text-text-dim hover:text-text">Earlier ideas</summary>
                  <ul className="mt-1.5 space-y-1.5">
                    {topic.data.previous.map((idea) => (
                      <li key={idea.changedAt} className="text-text-dim">
                        {idea.niche} <span className="text-text-faint">· until {new Date(idea.changedAt).toLocaleDateString()}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </section>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            <Stat label="Views" value={compact(channel.views)} />
            <Stat label="Median per post" value={channel.medianViews !== null ? compact(channel.medianViews) : '—'} />
            <Stat label="Engagement" value={channel.engagementRate !== null ? `${(channel.engagementRate * 100).toFixed(1)}%` : '—'} />
            <Stat
              label="Followers ±"
              value={channel.followersGained !== null ? `${channel.followersGained >= 0 ? '+' : ''}${compact(channel.followersGained)}` : '—'}
            />
            <Stat
              label="Earnings"
              value={channel.monetized === false ? 'not monetised' : channel.estimatedRevenue !== null ? `$${channel.estimatedRevenue.toFixed(2)}` : '—'}
            />
          </div>

          <section className="panel" aria-label="Growth">
            <div className="border-b border-line px-4 py-2.5">
              <h2 className="font-display text-sm font-medium text-text">Day by day, last {days === 365 ? 'year' : `${days} days`}</h2>
            </div>
            <ChannelGrowthChart channels={[channel]} />
          </section>

          <section className="panel space-y-3 p-4" aria-label="Analytics">
            <h2 className="font-display text-sm font-medium text-text">
              {channel.platform === 'YOUTUBE' ? 'YouTube Studio' : 'Business Suite'} · last {data.analytics.days} days
            </h2>
            {data.analytics.metrics.length ? (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {data.analytics.metrics.map((metric) => (
                  <Stat key={metric.key} label={metric.label} value={formatMetric(metric)} />
                ))}
              </div>
            ) : (
              <p className="text-xs text-text-faint">The daily read has not come back with figures yet.</p>
            )}
            {data.analytics.readAt ? <p className="text-[11px] text-text-faint">Read {formatRelativeTime(data.analytics.readAt)}</p> : null}
          </section>

          <div className="grid gap-4 lg:grid-cols-2">
            <PostList title="Top posts" posts={data.topPosts} onOpen={setOpen} />
            <PostList title="Latest posts" posts={data.recentPosts} onOpen={setOpen} />
          </div>

          {editable ? <ChannelProfileDialog open={editing} onClose={() => setEditing(false)} channel={channel} /> : null}
          {topic.data ? (
            <ImportReelDialog open={newIdea} onClose={() => setNewIdea(false)} nicheKey={topic.data.key} nicheLabel={topic.data.label} current={null} replace />
          ) : null}
        </div>
      ) : null}

      <PostDetailDialog post={open} onClose={() => setOpen(null)} />
    </>
  );
}

function PostList({ title, posts, onOpen }: { title: string; posts: PostDto[]; onOpen: (post: PostDto) => void }) {
  return (
    <section className="space-y-2" aria-label={title}>
      <h2 className="font-display text-sm font-medium text-text">{title}</h2>
      {posts.length ? (
        posts.map((post) => <PostCard key={post.id} post={post} onOpen={onOpen} />)
      ) : (
        <p className="text-xs text-text-faint">Nothing posted in this window.</p>
      )}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="panel min-w-0 px-3 py-2">
      <div className="truncate text-[10px] text-text-faint">{label}</div>
      <div className="truncate text-sm text-text">{value}</div>
    </div>
  );
}

function formatMetric(metric: ChannelMetric): string {
  const value = metric.value;
  if (value === null) return '—';
  switch (metric.format) {
    case 'percent':
      return `${value.toFixed(1)}%`;
    case 'hours':
      return `${(value / 3600).toFixed(value >= 36_000 ? 0 : 1)} h`;
    case 'duration':
      return `${Math.floor(value / 60)}:${String(Math.round(value % 60)).padStart(2, '0')}`;
    case 'money':
      return `$${value.toFixed(2)}`;
    default:
      return compact(value);
  }
}
