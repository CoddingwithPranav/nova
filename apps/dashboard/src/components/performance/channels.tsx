'use client';

import Link from 'next/link';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { type ChannelPerformance } from '@homelab/shared';
import { api } from '@/lib/api';
import { useToast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { compact, PlatformMark } from './platform';

/**
 * The Social page's channels: one card per YouTube channel or Facebook Page,
 * its own picture first, three numbers and where it stands against its own
 * platform's median. The whole card opens the channel's page
 * (`/social/channel/[id]`); the only control inside it is the ban's Clear,
 * which sits above the card's link.
 *
 * Channels compare only within a platform (docs/channels.md), which is why the
 * page shows one platform's cards at a time. Nothing here retires a channel —
 * that is a switch in Settings → Publishing.
 */

const STANDING: Record<ChannelPerformance['standing'], { label: string; className: string }> = {
  ahead: { label: 'Ahead', className: 'border-state-completed/40 bg-state-completed/10 text-state-completed' },
  even: { label: 'Even', className: 'border-line text-text-dim' },
  behind: { label: 'Behind', className: 'border-state-waiting/40 bg-state-waiting/10 text-state-waiting' },
};

export function ChannelGrid({ channels }: { channels: ChannelPerformance[] }) {
  return (
    <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
      {channels.map((channel) => (
        <li key={channel.credentialId} className="min-w-0">
          <ChannelCard channel={channel} />
        </li>
      ))}
    </ul>
  );
}

function ChannelCard({ channel }: { channel: ChannelPerformance }) {
  const standing = STANDING[channel.standing];
  const followerWord = channel.platform === 'YOUTUBE' ? 'subscribers' : 'followers';
  return (
    <article
      className={clsx(
        'panel relative flex h-full flex-col gap-3 p-4 transition-colors focus-within:border-signal hover:border-line-bright',
        !channel.enabled && 'opacity-60',
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        {channel.avatarUrl ? (
          <img src={channel.avatarUrl} alt="" referrerPolicy="no-referrer" className="size-14 shrink-0 rounded-full border border-line-bright/50 object-cover" />
        ) : (
          <span className="flex size-14 shrink-0 items-center justify-center rounded-full border border-line-bright/50 bg-ink">
            <PlatformMark platform={channel.platform} className="size-6" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-display text-sm font-medium text-text">
            <Link href={`/social/channel/${channel.credentialId}`} className="outline-none after:absolute after:inset-0 after:content-['']">
              {channel.label}
            </Link>
          </h3>
          <p className="truncate text-[11px] text-text-faint">
            {channel.handle ?? channel.category ?? ' '}
          </p>
          <p className="truncate text-xs text-text-dim">
            {channel.followers !== null ? `${compact(channel.followers)} ${followerWord}` : `${channel.posts} ${channel.posts === 1 ? 'post' : 'posts'}`}
            {!channel.enabled ? ', switched off' : ''}
          </p>
        </div>
        <span className={clsx('shrink-0 rounded-lg border px-1.5 py-0.5 text-[10px]', standing.className)} title="Against the median of its own platform">
          {standing.label}
        </span>
      </div>

      <dl className="grid grid-cols-3 gap-2 border-t border-line pt-3">
        <Figure label="Views" value={compact(channel.views)} />
        <Figure label="Median" value={channel.medianViews === null ? '—' : compact(channel.medianViews)} />
        <Figure label={channel.platform === 'YOUTUBE' ? 'Subs ±' : 'Followers ±'} value={signed(channel.followersGained)} />
      </dl>

      {channel.goal || channel.monetized !== null || channel.estimatedRevenue !== null ? (
        <div className="flex items-center justify-between gap-2 text-[11px] text-text-faint">
          {channel.goal ? <GoalCell goal={channel.goal} monetized={channel.monetized} /> : <span />}
          <Earnings channel={channel} />
        </div>
      ) : null}

      {channel.banReason ? (
        <div className="relative z-10">
          <BannedBadge credentialId={channel.credentialId} reason={channel.banReason} />
        </div>
      ) : null}
    </article>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-[10px] text-text-faint">{label}</dt>
      <dd className="tabular truncate text-sm text-text">{value}</dd>
    </div>
  );
}

/**
 * A policy-risk bench, with the only way to clear it. There is no
 * auto-release — this button is the one path back to posting, so it asks
 * for nothing more than a click (the bench itself is the hard gate).
 */
function BannedBadge({ credentialId, reason }: { credentialId: string; reason: string }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const unban = useMutation({
    mutationFn: () => api.credentials.unban(credentialId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['social'] });
      toast.success('Ban cleared — this account may post again.');
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not clear the ban.'),
  });

  return (
    <span className="mt-1 flex items-center gap-1.5">
      <span
        title={reason}
        className="rounded-lg border border-state-waiting/40 bg-state-waiting/10 px-1.5 py-0.5 text-[10px] text-state-waiting"
      >
        Banned — {reason}
      </span>
      <Button variant="ghost" size="sm" disabled={unban.isPending} onClick={() => unban.mutate()}>
        {unban.isPending ? 'Clearing…' : 'Clear ban'}
      </Button>
    </span>
  );
}

/**
 * Earnings, with "not monetised" told apart from "never asked".
 *
 * A dash for both would hide the one fact an operator deciding between
 * channels most needs: whether this one *can* earn at all.
 */
function Earnings({ channel }: { channel: ChannelPerformance }) {
  if (channel.monetized === false) return <span className="text-text-faint">not monetised</span>;
  if (channel.estimatedRevenue === null) return <span className="text-text-faint">—</span>;
  return <span className="tabular text-text-dim">${channel.estimatedRevenue.toFixed(2)}</span>;
}

/**
 * The channel's Settings → Growth goal, with a bar for the metrics that have
 * a single number, and a reached/not badge for monetization (which does not).
 * There is no goal start date, only `byDate`, so "overdue" is the only timing
 * judgment made here — not a pace projection this data cannot support.
 */
function GoalCell({ goal, monetized }: { goal: ChannelPerformance['goal']; monetized: boolean | null }) {
  if (!goal) return <span className="text-text-faint">—</span>;
  const byDate = new Date(goal.byDate).toLocaleDateString();

  if (goal.metric === 'monetization') {
    const reached = monetized === true;
    return (
      <span
        title={`Monetization by ${byDate}`}
        className={clsx(
          'rounded-lg border px-1.5 py-0.5 text-[10px]',
          reached ? 'border-state-completed/40 bg-state-completed/10 text-state-completed' : 'border-line bg-surface text-text-dim',
        )}
      >
        {reached ? 'Monetized' : 'Not yet'}
      </span>
    );
  }

  const met = goal.current !== null && goal.current >= goal.target;
  const overdue = !met && new Date(goal.byDate).getTime() < Date.now();
  const ratio = goal.target > 0 && goal.current !== null ? Math.min(1, goal.current / goal.target) : 0;
  const tone = met ? 'bg-state-completed' : overdue ? 'bg-state-waiting' : 'bg-signal';

  return (
    <div className="flex items-center gap-1.5" title={`${goal.metric} by ${byDate}${overdue ? ' — overdue' : ''}`}>
      <span className="relative h-2 w-14 shrink-0 rounded-sm bg-surface">
        <span className={clsx('absolute inset-y-0 left-0 rounded-sm', tone)} style={{ width: `${Math.max(met ? 100 : 2, ratio * 100)}%` }} />
      </span>
      <span className="whitespace-nowrap text-[10px] text-text-dim">
        {goal.current === null ? '—' : compact(goal.current)}/{compact(goal.target)}
      </span>
    </div>
  );
}

/** A gain needs its sign; "not known" is a dash, never a zero. */
function signed(value: number | null): string {
  if (value === null) return '—';
  return value > 0 ? `+${compact(value)}` : value < 0 ? `−${compact(Math.abs(value))}` : '0';
}
