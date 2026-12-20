'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { CalendarX, Clock } from 'lucide-react';
import { effectivePacing, PLATFORMS, type CredentialDto, type PublishingUsage, type UpcomingPost } from '@homelab/shared';
import { api } from '@/lib/api';
import { countdown, useNow } from '@/lib/countdown';
import { ProviderIcon } from './provider-icon';

/**
 * The constraints every automation publishes under: the order, the gap, and
 * each account's use of its day — the Automations page's Posting card, opened
 * from its header like the apps menu. What a run will meet is visible before
 * it is started, not discovered on its canvas.
 */
export function PublishingStrip() {
  const settings = useQuery({ queryKey: ['lab-settings'], queryFn: () => api.settings.lab.get() });
  const usage = useQuery({ queryKey: ['publishing-usage'], queryFn: () => api.settings.lab.publishingUsage(), refetchInterval: 60_000 });
  const credentials = useQuery({ queryKey: ['credentials'], queryFn: () => api.credentials.list() });
  const now = useNow();
  if (!settings.data) return null;

  const publishing = settings.data.publishing;
  const social = (credentials.data ?? []).filter((credential) =>
    Object.values(PLATFORMS).some((platform) => platform.credentialType === credential.type),
  );
  const byId = new Map((usage.data ?? []).map((row) => [row.credentialId, row]));

  return (
    <div className="space-y-3 text-xs text-text-dim">
      <div className="flex items-baseline justify-between gap-3 px-1">
        <span className="font-display text-[17px] font-semibold text-text">Posting</span>
        <span className="text-[11px] text-text-faint">{publishing.labGapMinutes} min between posts</span>
      </div>
      <div className="panel px-3.5 py-3">
        <div className="eyebrow mb-1.5">Posts go in this order</div>
        <div className="text-[13px] font-medium text-text">
          {publishing.order.map((platform) => PLATFORMS[platform].label).join(' → ')}
        </div>
      </div>
      {social.length ? (
        <div className="panel divide-y divide-line-bright/25 overflow-hidden">
          <div className="eyebrow px-3.5 pt-3 pb-2">Today, per channel</div>
          {social.map((account) => (
            <div key={account.id} className="flex items-center justify-between gap-3 px-3.5 py-2">
              <span className="min-w-0 truncate text-text-dim">{account.name}</span>
              <AccountUse account={account} usage={byId.get(account.id)} settings={publishing} now={now} />
            </div>
          ))}
        </div>
      ) : null}
      <Link href="/settings?tab=publishing" className="block px-1 text-[13px] font-medium text-signal hover:underline">
        Publishing settings
      </Link>
    </div>
  );
}

function AccountUse({
  account,
  usage,
  settings,
  now,
}: {
  account: CredentialDto;
  usage: PublishingUsage | undefined;
  settings: Parameters<typeof effectivePacing>[0];
  now: number;
}) {
  const platform = Object.values(PLATFORMS).find((entry) => entry.credentialType === account.type);
  if (!platform) return null;
  const cap = usage?.cap ?? effectivePacing(settings, account.id).maxPerDay;
  const used = usage?.last24h ?? 0;
  const full = Boolean(usage?.fullUntil);
  return (
    <span
      className={`tabular inline-flex shrink-0 items-center gap-1 ${full ? 'text-state-cancelled' : 'text-text'}`}
      title={
        full && usage?.fullUntil
          ? `${platform.label} "${account.name}" has made its ${cap} posts for the day; room again ${countdown(usage.fullUntil, now)} (${new Date(usage.fullUntil).toLocaleString()}). A run reaching it before then skips it.`
          : `${platform.label} "${account.name}": ${used} of ${cap || '∞'} posts in the last 24 h`
      }
    >
      <ProviderIcon icon={platform.brand} className="size-3" />
      {used}/{cap || '∞'}
      {full && usage?.fullUntil ? (
        <>
          <CalendarX size={11} strokeWidth={1.75} />
          full {countdown(usage.fullUntil, now)}
        </>
      ) : null}
    </span>
  );
}

/** "Next post: Facebook in 9:42" for one workflow, from the lab's upcoming posts. */
export function NextPost({ workflowId, upcoming }: { workflowId: string; upcoming: UpcomingPost[] | undefined }) {
  const now = useNow();
  const next = (upcoming ?? []).find((post) => post.workflowId === workflowId);
  if (!next) return null;
  return (
    <span
      className="inline-flex items-center gap-1 text-[11px] text-state-waiting"
      title={next.blockedReason ?? undefined}
    >
      <Clock size={11} strokeWidth={1.75} />
      next post {PLATFORMS[next.platform].label} {next.scheduledFor ? countdown(next.scheduledFor, now) : 'now'}
    </span>
  );
}
