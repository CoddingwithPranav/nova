'use client';

import Link from 'next/link';
import { useState } from 'react';
import clsx from 'clsx';
import { Loader2, RefreshCw } from 'lucide-react';
import type { FlowCapacityDto } from '@homelab/shared';
import { formatCountdown, formatRelativeTime } from '@/lib/format';
import { FLOW_STATE_DOT, useFlowCapacity, useReadCredits } from '@/components/flow/use-flow-capacity';
import { standingOf, useAccountStatus } from '@/components/gateway/use-account-status';

/**
 * Flow render capacity, as a gauge: how many clips can start now against what
 * the gateway lets through in an hour, what the lab has spent, and what the
 * accounts have left in credit.
 *
 * The gauge is the one loud thing on the overview. Everything a person checks
 * before starting a render is here — the needle, the next slot, the credits —
 * and the per-account detail is a strip of pills rather than a table, with the
 * full roster one link away on System.
 */
export function FlowCapacitySummary() {
  const capacity = useFlowCapacity();
  const gateways = capacity.data ?? [];
  if (capacity.isLoading || capacity.isError || gateways.length === 0) return null;

  return (
    <>
      {gateways.map((gateway) => (
        <Gateway key={gateway.credentialId} data={gateway} />
      ))}
    </>
  );
}

function Gateway({ data }: { data: FlowCapacityDto }) {
  // A gateway that is away, with nothing spent today, is one line — not a
  // gauge at zero and a roster of nobody taking the space under the status
  // sentence. The full panel returns the moment either changes.
  if (data.reachable === false && data.completedToday === 0) {
    return (
      <section className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl border border-line-bright/50 bg-panel px-4 py-2.5" aria-label="Flow video capacity">
        <h2 className="font-display text-sm font-medium text-text">Flow video capacity</h2>
        <span className="text-[11px] text-text-faint">via {data.credentialName}</span>
        <span className="rounded-lg border border-state-waiting/40 bg-state-waiting/10 px-1.5 py-0.5 text-[10px] text-state-waiting">gateway away</span>
        <span className="text-[11px] text-text-faint">nothing rendered today</span>
        <Link href="/settings?tab=generation" className="eyebrow ml-auto hover:text-signal">
          Full roster
        </Link>
      </section>
    );
  }
  return <GatewayPanel data={data} />;
}

function GatewayPanel({ data }: { data: FlowCapacityDto }) {
  const readCredits = useReadCredits(data.credentialId);
  const perHour = Math.max(1, Math.round(data.estimatedPerHour));
  const now = Math.min(perHour, Math.max(0, data.remainingNow));
  const reading = readCredits.isPending || Boolean(data.credits?.pending);
  // Who needs a person comes from the shared account status — the same rows
  // Settings → Gateway and the phone show — not from `usable`, which is false
  // for a signed-out, a flagged, a cooling and an out-of-credit account alike
  // and read all of them as "signed out" or "resting" (docs/flow-accounts.md).
  const status = useAccountStatus();
  const flowRows = (status.data?.rows ?? []).filter((row) => row.credentialId === data.credentialId && row.provider === 'flow');
  const named = (state: string) => flowRows.filter((row) => row.state === state);
  const signedOut = named('signed_out');
  const flagged = named('flagged');
  const troubled = named('problem');
  const cooling = named('cooling').length;
  // Two clips' worth or less: one more render and the gateway stops using it.
  const lowCredit = data.accounts.filter((account) => account.credits !== null && account.credits < 2 * CREDITS_PER_CLIP);
  // Name them: "2 signed out" sends the operator hunting through the roster.
  const who = (rows: typeof flowRows) => rows.map((row) => row.name).join(', ');
  const soonestFlag = flagged.map((row) => row.until).filter((until): until is string => Boolean(until)).sort()[0];
  const dotOf = (account: FlowCapacityDto['accounts'][number]) => {
    const standing = standingOf(status.data, data.credentialId, 'flow', account.account)?.state;
    if (standing === 'signed_out' || standing === 'flagged' || standing === 'problem') return 'bg-state-failed';
    return account.usable ? (FLOW_STATE_DOT[account.state] ?? 'bg-text-faint') : 'bg-state-queued';
  };
  const [expanded, setExpanded] = useState(false);

  return (
    <section className="panel" aria-label="Flow video capacity">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-4 py-2.5">
        <h2 className="font-display text-sm font-medium text-text">Flow video capacity</h2>
        <span className="text-[11px] text-text-faint">
          via {data.credentialName} · read {formatRelativeTime(data.readAt)}
        </span>
        {data.reachable === false ? (
          // The numbers below are defaults, not a reading. Said here, once,
          // rather than letting "0 usable accounts" stand as if it were true.
          <span className="rounded-lg border border-state-waiting/40 bg-state-waiting/10 px-1.5 py-0.5 text-[10px] text-state-waiting">
            gateway away — showing the lab&apos;s own counts only
          </span>
        ) : null}
        <Link href="/settings?tab=generation" className="eyebrow ml-auto hover:text-signal">
          Full roster
        </Link>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-4 px-4 py-4">
        <Gauge value={now} max={perHour} rendering={data.rendering} queued={data.queued} />

        <dl className="flex min-w-0 flex-1 flex-wrap gap-x-6 gap-y-3">
          <Figure label="Possible per hour" value={String(perHour)} unit="clips" detail={`${data.usableAccounts} usable account${data.usableAccounts === 1 ? '' : 's'}`} />
          <Figure label="Spent" value={String(data.completedLastHour)} unit="this hour" detail={`${data.completedToday} today`} />
          <div>
            <dt className="text-[11px] text-text-faint">Credits</dt>
            <dd className="mt-0.5 flex items-center gap-2">
              <span className="font-display text-2xl tabular text-text">{data.credits?.total ?? '—'}</span>
              <button
                type="button"
                onClick={() => readCredits.mutate()}
                disabled={reading}
                className="flex items-center gap-1 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-[10px] text-text hover:border-signal disabled:opacity-60"
                title="Loads every account's project page in a browser — expect a minute or more"
              >
                {reading ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
                {data.credits?.pending ? 'Reading…' : data.credits?.readAt ? 'Re-read' : 'Read'}
              </button>
            </dd>
            <dd className="mt-0.5 text-[11px] text-text-faint">
              {data.credits?.readAt
                ? `read ${formatRelativeTime(data.credits.readAt)}${data.credits.complete ? '' : ' · incomplete'}`
                : reading
                  ? 'reading every account’s balance…'
                  : 'not read yet'}
            </dd>
          </div>
        </dl>
      </div>

      {/*
        Nineteen accounts as chips took more room than every number above
        them. A dot per account says the same at a glance - green ready,
        amber pausing or resting, red signed out - and the chips are one
        click away for whoever wants the numbers.
      */}
      <div className="border-t border-line px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <ul className="flex flex-wrap items-center gap-1" aria-label="Accounts">
            {data.accounts.map((account) => (
              <li
                key={account.account}
                className={clsx('size-2.5 rounded-full', dotOf(account))}
                title={`${account.email ?? account.account} · ${standingOf(status.data, data.credentialId, 'flow', account.account)?.note ?? account.state}${account.state === 'busy' ? ' · rendering' : ''} · ${account.completedToday} today${account.credits !== null ? ` · ${account.credits} credits` : ''}`}
              />
            ))}
          </ul>
          <span className="text-[11px] text-text-faint">
            {data.accounts.length} accounts · no pacing, one clip at a time each
          </span>
          {signedOut.length > 0 ? (
            <span className="text-[11px] text-state-failed" title={who(signedOut)}>
              {signedOut.length} signed out — <Link href="/settings?tab=gateway" className="underline underline-offset-2">Sign in</Link>
            </span>
          ) : null}
          {flagged.length > 0 ? (
            <span className="text-[11px] text-state-failed" title={flagged.map((row) => row.note).join('\n')}>
              {flagged.length} flagged{soonestFlag ? ` (first lifts ${formatCountdown(soonestFlag)})` : ''} —{' '}
              <Link href="/settings?tab=generation" className="underline underline-offset-2">Open Flow · Unflag</Link>
            </span>
          ) : null}
          {troubled.length > 0 ? (
            <span className="text-[11px] text-state-failed" title={troubled.map((row) => `${row.name}: ${row.note}`).join('\n')}>
              {troubled.length} not ready — <Link href="/settings?tab=gateway" className="underline underline-offset-2">Check</Link>
            </span>
          ) : null}
          {cooling > 0 ? <span className="text-[11px] text-state-queued">{cooling} cooling after Google pushed back</span> : null}
          {lowCredit.length > 0 ? (
            <span
              className="text-[11px] text-state-queued"
              title={lowCredit.map((account) => `${account.email ?? account.account}: ${account.credits} credits`).join('\n')}
            >
              {lowCredit.length} low on credits
            </span>
          ) : null}
          <button type="button" onClick={() => setExpanded((on) => !on)} className="eyebrow ml-auto hover:text-signal">
            {expanded ? 'Hide accounts' : 'Show accounts'}
          </button>
        </div>
        {expanded ? (
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {data.accounts.map((account) => (
              <li
                key={account.account}
                className={clsx(
                  'flex items-center gap-2 rounded-2xl border px-2 py-1 text-[11px]',
                  dotOf(account) === 'bg-state-failed' ? 'border-state-failed/40 text-state-failed' : 'border-line bg-ink/40 text-text-dim',
                )}
                title={`${account.account}${account.email ? ` · ${account.email}` : ''} · ${account.state}`}
              >
                <span className={clsx('size-1.5 rounded-full', dotOf(account))} aria-hidden />
                <span className="max-w-[16ch] truncate text-text">{shortEmail(account.email) ?? account.account}</span>
                {account.state === 'busy' ? <span>rendering</span> : null}
                {account.credits !== null ? (
                  <span
                    className={clsx('tabular', creditTone(account.credits))}
                    title={account.creditsAt ? `read ${formatRelativeTime(account.creditsAt)}` : undefined}
                  >
                    {account.credits < CREDITS_PER_CLIP ? 'out' : `${account.credits} cr`}
                    {account.creditsAt ? <span className="text-text-faint"> · {formatRelativeTime(account.creditsAt)}</span> : null}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}

/** What one Omni 10 s clip costs (measured); the gateway's `FLOW_MIN_CREDITS` refuses an account below it. */
const CREDITS_PER_CLIP = 15;

function creditTone(credits: number): string {
  if (credits < CREDITS_PER_CLIP) return 'text-state-failed';
  if (credits < 2 * CREDITS_PER_CLIP) return 'text-state-queued';
  return 'text-text-faint';
}

/** The local part of an address — a chip has room for a name, not a domain. */
function shortEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.indexOf('@');
  return at > 0 ? email.slice(0, at) : email;
}

function Figure({ label, value, unit, detail }: { label: string; value: string; unit: string; detail: string }) {
  return (
    <div>
      <dt className="text-[11px] text-text-faint">{label}</dt>
      <dd className="mt-0.5 flex items-baseline gap-1.5">
        <span className="font-display text-2xl tabular text-text">{value}</span>
        <span className="text-[11px] text-text-dim">{unit}</span>
      </dd>
      <dd className="mt-0.5 text-[11px] text-text-faint">{detail}</dd>
    </div>
  );
}

/**
 * A 240° arc from empty to full — read like a fuel gauge. The needle is what
 * can start this minute; the arc's length is what an hour can do.
 */
function Gauge({
  value,
  max,
  rendering,
  queued,
}: {
  value: number;
  max: number;
  rendering: number;
  queued: number;
}) {
  const size = 168;
  const stroke = 10;
  const r = (size - stroke) / 2 - 4;
  const cx = size / 2;
  const cy = size / 2;
  const start = 150; // degrees, clockwise from 12 o'clock → bottom-left
  const sweep = 240;
  const fraction = max > 0 ? value / max : 0;

  const arc = (from: number, to: number) => {
    const a0 = ((from - 90) * Math.PI) / 180;
    const a1 = ((to - 90) * Math.PI) / 180;
    const large = to - from > 180 ? 1 : 0;
    return `M ${cx + r * Math.cos(a0)} ${cy + r * Math.sin(a0)} A ${r} ${r} 0 ${large} 1 ${cx + r * Math.cos(a1)} ${cy + r * Math.sin(a1)}`;
  };
  const tone = fraction === 0 ? 'var(--color-text-faint)' : fraction < 0.25 ? 'var(--color-state-cancelled)' : 'var(--color-signal)';

  return (
    <div className="relative mx-auto" style={{ width: size, height: size }}>
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} role="img" aria-label={`${value} of ${max} clips can start now`}>
        <path d={arc(start, start + sweep)} fill="none" stroke="var(--color-line)" strokeWidth={stroke} strokeLinecap="round" />
        {fraction > 0 ? (
          <path d={arc(start, start + Math.max(2, sweep * fraction))} fill="none" stroke={tone} strokeWidth={stroke} strokeLinecap="round" />
        ) : null}
        {/* Tick marks at quarters, recessive. */}
        {[0.25, 0.5, 0.75].map((tick) => {
          const angle = ((start + sweep * tick - 90) * Math.PI) / 180;
          return (
            <line
              key={tick}
              x1={cx + (r - stroke) * Math.cos(angle)}
              y1={cy + (r - stroke) * Math.sin(angle)}
              x2={cx + (r - stroke + 4) * Math.cos(angle)}
              y2={cy + (r - stroke + 4) * Math.sin(angle)}
              stroke="var(--color-line-bright)"
              strokeWidth="1"
            />
          );
        })}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        <span className="font-display text-4xl font-medium tabular leading-none text-text">{value}</span>
        <span className="mt-1 text-[11px] text-text-dim">can start now</span>
        <span className="mt-2 text-[10px] text-text-faint">
          {rendering + queued > 0 ? `${rendering} rendering · ${queued} queued` : 'all accounts ready'}
        </span>
      </div>
    </div>
  );
}
