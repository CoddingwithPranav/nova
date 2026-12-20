'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import {
  accountEnabled,
  effectivePacing,
  PLATFORM_POSTING_LIMITS,
  PLATFORMS,
  platformEnabled,
  publishingRiskReport,
  SOCIAL_PLATFORMS,
  type CredentialDto,
  type LabSettings,
  type PublishingRiskReport,
  type PublishingUsage,
  type SocialPlatform,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { countdown, useNow } from '@/lib/countdown';
import { useToast } from '../ui/toast';
import { useConfirm } from '../ui/confirm';
import { ProviderIcon } from './provider-icon';

const FIELD =
  'mt-1.5 w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text placeholder:text-text-faint focus:border-signal focus:outline-none';

/**
 * The lab's own knobs: how fast one account may post, and whether a finished
 * run's intermediate files are kept. Saved to the database, read by the
 * worker every half minute — no restart, no `.env`.
 */
export function PublishingPanel() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['lab-settings'], queryFn: () => api.settings.lab.get() });
  const [draft, setDraft] = useState<LabSettings | null>(null);

  useEffect(() => {
    if (settings.data && !draft) setDraft(settings.data);
  }, [settings.data, draft]);

  const confirm = useConfirm();
  const social = useQuery({ queryKey: ['credentials', 'social'], queryFn: () => api.credentials.list(), select: socialAccountsOf });
  const usage = useQuery({ queryKey: ['publishing-usage'], queryFn: () => api.settings.lab.publishingUsage(), refetchInterval: 60_000 });

  const save = useMutation({
    mutationFn: (next: LabSettings) => api.settings.lab.update(next),
    onSuccess: (saved) => {
      queryClient.setQueryData(['lab-settings'], saved);
      setDraft(saved);
      toast.success('Saved. The worker picks it up within half a minute.');
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not save.'),
  });

  if (!draft) {
    return <p className="text-xs text-text-faint">{settings.isError ? 'Could not load the settings.' : 'Loading…'}</p>;
  }

  const changed = JSON.stringify(draft) !== JSON.stringify(settings.data);
  const setPublishing = (field: 'minGapMinutes' | 'maxPerDay' | 'labGapMinutes', value: number) =>
    setDraft({ ...draft, publishing: { ...draft.publishing, [field]: Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0 } });

  /**
   * Saves — but a limit high enough to get an account restricted is said out
   * loud first, account by account. Overrides for accounts that are no longer
   * connected are dropped on the way.
   */
  const submit = async () => {
    const accounts = social.data ?? [];
    const live = new Set(accounts.map((account) => account.id));
    const keep = ([id]: [string, unknown]) => !social.data || live.has(id);
    const next: LabSettings = {
      ...draft,
      publishing: {
        ...draft.publishing,
        accounts: Object.fromEntries(Object.entries(draft.publishing.accounts).filter(keep)),
      },
      // A switch for a channel that is gone would sit in the row forever, and
      // silence a *new* channel that happened to be given the same id.
      platforms: {
        ...draft.platforms,
        accounts: Object.fromEntries(Object.entries(draft.platforms.accounts).filter(keep)),
      },
    };
    // Every account is measured against its own platform, override or not:
    // a default that is fine for TikTok can be too much for a new Instagram.
    const risky = accounts
      .map((account) => {
        const limits = effectivePacing(next.publishing, account.id);
        return { account, limits, report: publishingRiskReport(limits.maxPerDay, limits.minGapMinutes, account.type) };
      })
      .filter(({ report }) => report.risk === 'danger')
      .map(({ account, limits, report }) => `${account.platform} · ${account.name}: ${describeLimits(limits.maxPerDay, limits.minGapMinutes)} — ${report.reason}`);
    if (risky.length > 0) {
      const confirmed = await confirm({
        title: 'Save limits with a high ban risk?',
        danger: true,
        confirmLabel: 'Save anyway',
        body: (
          <>
            <span className="block">
              These accounts would post faster than their platforms tolerate, by the numbers under "Platform limits".
              Meta restricted this app on 2026-09-13 for exactly this kind of burst.
            </span>
            <span className="mt-2 block text-xs">{risky.map((line) => <span key={line} className="block">{line}</span>)}</span>
          </>
        ),
      });
      if (!confirmed) return;
    }
    save.mutate(next);
  };

  return (
    <div className="space-y-4">
      <section className="panel p-4">
        <h2 className="font-display text-[15px] font-semibold text-text">Publishing pace — default for every account</h2>
        <p className="mt-1 text-xs text-text-dim">
          Per social account, across every run. A post inside a gap waits in the queue, showing "Held for pacing"
          and a countdown to its slot, and goes out by itself when that time comes. A post to an account that has
          already made its posts for the day is <span className="text-text">skipped</span> for that run — the node
          says "Daily limit", Discord is told, and the next run posts once the day has room. 0 turns a limit off.
        </p>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="block">
            <span className="eyebrow">Minutes between posts</span>
            <input
              type="number"
              min={0}
              max={1440}
              value={draft.publishing.minGapMinutes}
              onChange={(event) => setPublishing('minGapMinutes', Number(event.target.value))}
              className={FIELD}
            />
          </label>
          <label className="block">
            <span className="eyebrow">Posts per day</span>
            <input
              type="number"
              min={0}
              max={50}
              value={draft.publishing.maxPerDay}
              onChange={(event) => setPublishing('maxPerDay', Number(event.target.value))}
              className={FIELD}
            />
          </label>
          <label className="block">
            <span className="eyebrow">Minutes between any two posts</span>
            <input
              type="number"
              min={0}
              max={1440}
              value={draft.publishing.labGapMinutes}
              onChange={(event) => setPublishing('labGapMinutes', Number(event.target.value))}
              className={FIELD}
              title="Across every account and platform: no two posts in the lab closer than this."
            />
          </label>
        </div>
        <p className="mt-2 text-[11px] text-text-faint">
          The first two apply to each account on its own; the third spaces posts across all of them, so a run's
          posts go out one at a time, in the order below. 0 turns a limit off.
        </p>
        <RiskNote report={publishingRiskReport(draft.publishing.maxPerDay, draft.publishing.minGapMinutes)} />
        <p className="mt-2 text-[11px] text-text-faint">
          The Facebook Page post and a Facebook Reel go through the same account, so they share its daily posts.
        </p>
      </section>

      <OrderSection draft={draft} setDraft={setDraft} />

      <UpcomingPosts />

      <PerAccountSection
        draft={draft}
        setDraft={setDraft}
        accounts={social.data ?? null}
        usage={usage.data ?? []}
      />

      <PlatformsSection draft={draft} setDraft={setDraft} accounts={social.data ?? null} />

      <PlatformLimits />

      <AlertsSection draft={draft} setDraft={setDraft} />

      <button
        type="button"
        disabled={!changed || save.isPending}
        onClick={() => void submit()}
        className="rounded-full border border-signal px-3 py-1.5 text-xs text-signal transition-colors hover:bg-signal/10 disabled:opacity-40"
      >
        {save.isPending ? 'Saving…' : 'Save'}
      </button>
    </div>
  );
}

/**
 * The order one run's posts go out in, each "minutes between any two posts"
 * after the last. The only place this is decided — a publisher node has no
 * delay of its own (ADR 0026).
 */
function OrderSection({ draft, setDraft }: { draft: LabSettings; setDraft: (next: LabSettings) => void }) {
  const order = draft.publishing.order;
  const move = (index: number, by: -1 | 1) => {
    const next = [...order];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    setDraft({ ...draft, publishing: { ...draft.publishing, order: next } });
  };
  return (
    <section className="panel p-4">
      <h2 className="font-display text-[15px] font-semibold text-text">Order of a run&apos;s posts</h2>
      <p className="mt-1 text-xs text-text-dim">
        After a run is approved, its posts go out in this order, {draft.publishing.labGapMinutes} min apart. A platform
        waits for the one above it; one skipped at its daily limit lets the next go.
      </p>
      <ol className="mt-3 space-y-1">
        {order.map((platform, index) => (
          <li key={platform} className="flex items-center gap-2 rounded-2xl border border-line-bright/50 px-2 py-1.5">
            <span className="w-4 text-[11px] text-text-faint">{index + 1}</span>
            <ProviderIcon icon={PLATFORMS[platform].brand} className="size-3.5" />
            <span className="flex-1 text-xs text-text">{PLATFORMS[platform].label}</span>
            {index > 0 ? (
              <span className="text-[11px] text-text-faint">+{draft.publishing.labGapMinutes * index} min</span>
            ) : (
              <span className="text-[11px] text-text-faint">first</span>
            )}
            <button
              type="button"
              disabled={index === 0}
              onClick={() => move(index, -1)}
              aria-label={`Move ${PLATFORMS[platform].label} up`}
              className="rounded-full px-1.5 text-xs text-text-dim hover:text-text disabled:opacity-30"
            >
              ↑
            </button>
            <button
              type="button"
              disabled={index === order.length - 1}
              onClick={() => move(index, 1)}
              aria-label={`Move ${PLATFORMS[platform].label} down`}
              className="rounded-full px-1.5 text-xs text-text-dim hover:text-text disabled:opacity-30"
            >
              ↓
            </button>
          </li>
        ))}
      </ol>
      <p className="mt-2 text-[11px] text-text-faint">
        The +minutes are the earliest each can go; an account&apos;s own gap can push it later.
      </p>
    </section>
  );
}

/** Every post waiting to go out, with its countdown and the rule holding it. */
function UpcomingPosts() {
  const upcoming = useQuery({
    queryKey: ['publishing-upcoming'],
    queryFn: () => api.settings.lab.publishingUpcoming(),
    refetchInterval: 15_000,
  });
  const now = useNow();
  const rows = upcoming.data ?? [];
  return (
    <section className="panel p-4">
      <h2 className="font-display text-[15px] font-semibold text-text">Upcoming posts</h2>
      {rows.length === 0 ? (
        <p className="mt-1 text-xs text-text-faint">Nothing is waiting to post.</p>
      ) : (
        <ul className="mt-2 divide-y divide-line-bright/25">
          {rows.map((row) => (
            <li key={row.jobId} className="flex items-start gap-2 py-2">
              <ProviderIcon icon={PLATFORMS[row.platform].brand} className="size-3.5" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs text-text">
                  {PLATFORMS[row.platform].label}
                  {row.accountLabel ? ` · ${row.accountLabel}` : ''}
                  {row.workflowName ? <span className="text-text-faint"> — {row.workflowName}</span> : null}
                </span>
                {row.blockedReason ? (
                  <span className="block text-[11px] text-text-faint">{row.blockedReason}</span>
                ) : null}
              </span>
              <span className="shrink-0 text-xs text-signal" title={row.scheduledFor ?? undefined}>
                {row.scheduledFor ? countdown(row.scheduledFor, now) : 'next'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const ALERT_KINDS: { field: 'contentRefused' | 'gatewayOutage' | 'accountIssues' | 'jobFailures'; title: string; detail: string }[] = [
  {
    field: 'contentRefused',
    title: 'Content refused.',
    detail:
      "A provider's content filter refused a prompt, and the node's own rewrites were refused too. The alert carries the prompts it tried.",
  },
  {
    field: 'gatewayOutage',
    title: 'AI gateway down and back.',
    detail:
      'Work is waiting because the gateway stopped answering — and, once it answers again, how many nodes resumed. Waiting nodes spend no attempts for up to six hours.',
  },
  {
    field: 'accountIssues',
    title: 'Accounts signed out or out of quota.',
    detail: 'Every account on a provider signed out, or a rate limit stopped work. At most one per provider an hour.',
  },
  {
    field: 'jobFailures',
    title: 'Any other failure.',
    detail:
      'A job that failed for a reason the alerts above do not cover: a bad answer from a model, a permanent tool error. Once per cause an hour, not once per job.',
  },
];

/** Where the lab tells you something went wrong without being asked: a push to every phone signed in. */
function AlertsSection({ draft, setDraft }: { draft: LabSettings; setDraft: (next: LabSettings) => void }) {
  const notifications = draft.notifications;
  const set = (patch: Partial<LabSettings['notifications']>) =>
    setDraft({ ...draft, notifications: { ...notifications, ...patch } });

  return (
    <section className="panel p-4">
      <h2 className="font-display text-[15px] font-semibold text-text">Alerts</h2>
      <p className="mt-1 text-xs text-text-dim">
        Sent as a push notification to every phone signed in — no Discord credential needed. "Accounts signed out or out of
        quota" only rings a phone that has account alerts turned on, in the app's own Settings.
      </p>
      <div className="mt-3 space-y-2">
        {ALERT_KINDS.map((kind) => (
          <label key={kind.field} className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={notifications[kind.field]}
              onChange={(event) => set({ [kind.field]: event.target.checked })}
              className="mt-0.5 size-3.5 cursor-pointer accent-signal"
            />
            <span className="text-xs text-text-dim">
              <span className="text-text">{kind.title}</span> {kind.detail}
            </span>
          </label>
        ))}
      </div>
    </section>
  );
}

/** The social accounts a publisher can post as, by the credential types in `PLATFORMS`. */
type SocialAccount = CredentialDto & { platform: string; platformKey: SocialPlatform; icon: string };

function socialAccountsOf(credentials: CredentialDto[]): SocialAccount[] {
  const byType = new Map(
    Object.entries(PLATFORMS).map(([key, platform]) => [
      platform.credentialType,
      { label: platform.label, icon: key.toLowerCase(), key: key as SocialPlatform },
    ]),
  );
  return credentials
    .filter((credential) => byType.has(credential.type))
    .map((credential) => ({
      ...credential,
      platform: byType.get(credential.type)!.label,
      platformKey: byType.get(credential.type)!.key,
      icon: byType.get(credential.type)!.icon,
    }))
    .sort((a, b) => a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name));
}

function describeLimits(maxPerDay: number, minGapMinutes: number): string {
  const perDay = maxPerDay === 0 ? 'no daily cap' : `${maxPerDay} a day`;
  const gap = minGapMinutes === 0 ? 'no gap' : `${minGapMinutes} min apart`;
  return `${perDay}, ${gap}`;
}

function RiskNote({ report }: { report: PublishingRiskReport }) {
  if (report.risk === 'ok') return null;
  return (
    <p
      className={clsx(
        'mt-2 rounded-lg border px-2 py-1.5 text-[11px]',
        report.risk === 'danger' ? 'border-state-failed/40 bg-state-failed/10 text-state-failed' : 'border-state-waiting/40 bg-state-waiting/10 text-state-waiting',
      )}
    >
      {report.risk === 'danger' ? 'High ban risk. ' : 'Above the safe rate. '}
      {report.reason}
    </p>
  );
}

function RiskBadge({ report }: { report: PublishingRiskReport }) {
  if (report.risk === 'ok') return null;
  return (
    <span
      title={report.reason ?? undefined}
      className={clsx(
        'shrink-0 rounded-lg border px-1 text-[9px] uppercase tracking-wide',
        report.risk === 'danger' ? 'border-state-failed/40 bg-state-failed/10 text-state-failed' : 'border-state-waiting/40 bg-state-waiting/10 text-state-waiting',
      )}
    >
      {report.risk === 'danger' ? 'ban risk' : 'high'}
    </span>
  );
}

/**
 * The numbers the warnings are measured against, with where they came from —
 * so a warning is something the operator can check, not a guess.
 */
function PlatformLimits() {
  return (
    <section className="panel p-4">
      <h2 className="font-display text-[15px] font-semibold text-text">Platform limits</h2>
      <p className="mt-1 text-xs text-text-dim">
        What each platform tolerates per account, checked 2026-09-14. The hard cap is what the platform refuses past; the
        spam thresholds are far lower and are where accounts actually get restricted.
      </p>
      <div className="mt-3">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="eyebrow">
              <th className="py-1.5 pr-2 font-normal">Platform</th>
              <th className="py-1.5 pr-2 font-normal">Normal</th>
              <th className="py-1.5 pr-2 font-normal">Flagged from</th>
              <th className="hidden py-1.5 pr-2 font-normal sm:table-cell">Hard cap / 24 h</th>
              <th className="hidden py-1.5 font-normal md:table-cell">Why</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(PLATFORM_POSTING_LIMITS).map(([type, limits]) => (
              <tr key={type} className="border-t border-line-bright/30 align-top">
                <td className="py-2 pr-2 text-text">{limits.label}</td>
                <td className="py-2 pr-2 tabular text-state-completed">≤ {limits.safe} a day</td>
                <td className="py-2 pr-2 tabular text-state-failed">{limits.danger} a day</td>
                <td className="hidden py-2 pr-2 tabular text-text-dim sm:table-cell">{limits.hardCap ?? 'not published'}</td>
                <td className="hidden py-2 text-text-dim md:table-cell">
                  {limits.basis}{' '}
                  {limits.sources.map((url, index) => (
                    <a key={url} href={url} target="_blank" rel="noreferrer" className="text-signal hover:underline">
                      [{index + 1}]
                    </a>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-[11px] text-text-faint">
        Every platform: posts under 20 minutes apart are a burst; hours apart is what looks human.
      </p>
    </section>
  );
}

/**
 * The day-to-day switch: which platforms and which channels the lab may post
 * to right now.
 *
 * Deliberately not the Tools page's Disable, which is structural — disabling a
 * tool makes every saved graph naming it invalid. Here the automations are
 * left exactly as they are and the publisher is skipped at admission, so a
 * week off Instagram costs nothing to undo.
 *
 * Absent means on, so a channel connected after this was last saved publishes
 * without anyone coming here to turn it on.
 */
function PlatformsSection({
  draft,
  setDraft,
  accounts,
}: {
  draft: LabSettings;
  setDraft: (next: LabSettings) => void;
  accounts: SocialAccount[] | null;
}) {
  const setPlatform = (platform: SocialPlatform, on: boolean) => {
    const enabled = { ...draft.platforms.enabled };
    if (on) delete enabled[platform];
    else enabled[platform] = false;
    setDraft({ ...draft, platforms: { ...draft.platforms, enabled } });
  };
  const setAccount = (id: string, on: boolean) => {
    const next = { ...draft.platforms.accounts };
    if (on) delete next[id];
    else next[id] = false;
    setDraft({ ...draft, platforms: { ...draft.platforms, accounts: next } });
  };

  const offCount =
    SOCIAL_PLATFORMS.filter((platform) => !platformEnabled(draft.platforms, platform)).length +
    (accounts ?? []).filter((account) => !accountEnabled(draft.platforms, account.id)).length;

  return (
    <section className="panel p-4">
      <h2 className="font-display text-[15px] font-semibold text-text">Platforms &amp; channels</h2>
      <p className="mt-1 text-xs text-text-dim">
        Turn a platform or one channel off and the lab stops posting to it — the automations are left alone, and each
        post that would have gone out is skipped and said so on the run. Turning it back on takes effect within half a
        minute. {offCount > 0 ? <span className="text-state-waiting">{offCount} switched off.</span> : 'Everything is on.'}
      </p>

      <div className="mt-3 space-y-2">
        {SOCIAL_PLATFORMS.map((platform) => {
          const on = platformEnabled(draft.platforms, platform);
          const channels = (accounts ?? []).filter((account) => account.platformKey === platform);
          return (
            <div key={platform} className={clsx('rounded-2xl border border-line-bright/50 p-3', !on && 'opacity-60')}>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={on}
                  onChange={(event) => setPlatform(platform, event.target.checked)}
                  className="size-3.5 cursor-pointer accent-signal"
                />
                <ProviderIcon icon={platform.toLowerCase()} className="size-4 shrink-0" />
                <span className="text-sm text-text">{PLATFORMS[platform].label}</span>
                {!on ? <span className="text-[10px] uppercase tracking-wide text-state-waiting">off</span> : null}
              </label>

              {channels.length === 0 ? (
                <p className="mt-2 pl-7 text-[11px] text-text-faint">
                  {accounts === null ? 'Loading channels…' : 'No channel connected — Settings → Integrations.'}
                </p>
              ) : (
                <div className="mt-2 space-y-1 pl-7">
                  {channels.map((account) => {
                    const channelOn = accountEnabled(draft.platforms, account.id);
                    return (
                      <label key={account.id} className="flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={channelOn}
                          disabled={!on}
                          onChange={(event) => setAccount(account.id, event.target.checked)}
                          className="size-3 cursor-pointer accent-signal disabled:cursor-not-allowed"
                        />
                        <span className={clsx('truncate text-xs', channelOn && on ? 'text-text-dim' : 'text-text-faint')}>
                          {account.name}
                        </span>
                        {/* The platform switch wins, so say so rather than showing a tick that does nothing. */}
                        {!on ? (
                          <span className="text-[10px] text-text-faint">held by {PLATFORMS[platform].label}</span>
                        ) : !channelOn ? (
                          <span className="text-[10px] uppercase tracking-wide text-state-waiting">off</span>
                        ) : null}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * One row per connected social account: its own posts-per-day and gap, or
 * the default (an empty box shows the default as its placeholder). What is
 * set here is the limit for that account across every run.
 */
function PerAccountSection({
  draft,
  setDraft,
  accounts,
  usage,
}: {
  draft: LabSettings;
  setDraft: (next: LabSettings) => void;
  accounts: (CredentialDto & { platform: string; icon: string })[] | null;
  usage: PublishingUsage[];
}) {
  const used = new Map(usage.map((entry) => [entry.credentialId, entry]));
  const setOverride = (id: string, field: 'maxPerDay' | 'minGapMinutes', raw: string) => {
    const current = { ...(draft.publishing.accounts[id] ?? {}) };
    if (raw.trim() === '') delete current[field];
    else current[field] = Math.max(0, Math.min(field === 'maxPerDay' ? 50 : 1440, Math.round(Number(raw) || 0)));
    const accountsNext = { ...draft.publishing.accounts };
    if (Object.keys(current).length === 0) delete accountsNext[id];
    else accountsNext[id] = current;
    setDraft({ ...draft, publishing: { ...draft.publishing, accounts: accountsNext } });
  };
  const reset = (id: string) => {
    const accountsNext = { ...draft.publishing.accounts };
    delete accountsNext[id];
    setDraft({ ...draft, publishing: { ...draft.publishing, accounts: accountsNext } });
  };

  return (
    <section className="panel p-4">
      <h2 className="font-display text-[15px] font-semibold text-text">Per account</h2>
      <p className="mt-1 text-xs text-text-dim">
        Give one account its own limit — fewer for a new account, more for an established channel. Leave a box empty to
        use the default above. Counted over the last 24 hours, across every run.
      </p>
      {accounts === null ? (
        <p className="mt-3 text-xs text-text-faint">Loading accounts…</p>
      ) : accounts.length === 0 ? (
        <p className="mt-3 text-xs text-text-faint">No social account is connected yet — Settings → Integrations.</p>
      ) : (
        <div className="mt-3">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="eyebrow">
                <th className="py-1.5 pr-2 font-normal">Account</th>
                <th className="py-1.5 pr-2 font-normal">Posts per day</th>
                <th className="py-1.5 pr-2 font-normal">Minutes between</th>
                <th className="hidden py-1.5 pr-2 font-normal md:table-cell">Last 24 h</th>
                <th className="py-1.5 font-normal" />
              </tr>
            </thead>
            <tbody>
              {accounts.map((account) => {
                const own = draft.publishing.accounts[account.id] ?? {};
                const limits = effectivePacing(draft.publishing, account.id);
                const today = used.get(account.id);
                const report = publishingRiskReport(limits.maxPerDay, limits.minGapMinutes, account.type);
                return (
                  <tr key={account.id} className="border-t border-line-bright/30 align-middle">
                    <td className="py-2 pr-2">
                      <span className="flex items-center gap-2">
                        <ProviderIcon icon={account.icon} className="size-4 shrink-0" />
                        <span className="min-w-0">
                          <span className="block truncate text-text">{account.name}</span>
                          <span className="block text-[10px] text-text-faint">
                            {account.platform}
                            {account.type === 'facebook-pages' ? ' · covers every Page on this connection' : ''}
                          </span>
                        </span>
                      </span>
                    </td>
                    <td className="py-2 pr-2">
                      <input
                        type="number"
                        min={0}
                        max={50}
                        value={own.maxPerDay ?? ''}
                        placeholder={`${draft.publishing.maxPerDay} (default)`}
                        onChange={(event) => setOverride(account.id, 'maxPerDay', event.target.value)}
                        className="w-20 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs sm:w-28 text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
                        aria-label={`Posts per day for ${account.name}`}
                      />
                    </td>
                    <td className="py-2 pr-2">
                      <input
                        type="number"
                        min={0}
                        max={1440}
                        value={own.minGapMinutes ?? ''}
                        placeholder={`${draft.publishing.minGapMinutes} (default)`}
                        onChange={(event) => setOverride(account.id, 'minGapMinutes', event.target.value)}
                        className="w-20 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs sm:w-28 text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
                        aria-label={`Minutes between posts for ${account.name}`}
                      />
                    </td>
                    <td className="hidden py-2 pr-2 tabular text-text-dim md:table-cell">
                      {today ? `${today.last24h}${limits.maxPerDay > 0 ? ` of ${limits.maxPerDay}` : ''}` : '—'}
                      {today?.nextSlotAt ? (
                        <span className="block text-[10px] text-text-faint">
                          next {new Date(today.nextSlotAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}
                        </span>
                      ) : null}
                    </td>
                    <td className="py-2">
                      <span className="flex items-center justify-end gap-2">
                        <RiskBadge report={report} />
                        {limits.overridden ? (
                          <button type="button" onClick={() => reset(account.id)} className="text-[11px] text-signal hover:underline">
                            Reset
                          </button>
                        ) : null}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
