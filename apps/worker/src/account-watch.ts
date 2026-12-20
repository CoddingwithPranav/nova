import type { PrismaClient } from '@homelab/db';
import type { CredentialVault } from '@homelab/credentials';
import { accountProblemOf, GOOGLE_FAMILY, LIVE_RECOVERY, type GatewayRoster } from '@homelab/shared';
import type { HttpClient } from '@homelab/tool-sdk';
import { FINE, gatewayGet, gatewaysOf, type AccountProblem } from './account-check.js';
import { createLogger } from './logger.js';

const logger = createLogger('account-watch');

/** How often the roster is read. Both reads are cached on the gateway: no browser, no probe. */
export const WATCH_INTERVAL_MS = 5 * 60_000;
/**
 * A fine check this recent outranks the roster's flag: a sign-in just
 * finished, or Check now just said so, and the roster's cached state may not
 * have caught up yet.
 */
export const FRESH_FINE_MS = 15 * 60_000;

export interface LatestCheck {
  provider: string;
  account: string;
  state: string;
  checkedAt: Date;
}

export interface FlowLimitRow {
  account: string;
  state: string;
  flagged_until?: string | null;
  flag_reason?: string | null;
}

/**
 * The accounts that went bad since anyone last said so: signed out on the
 * roster (a Flow run found it, the keep-alive did) or flagged by Flow, whose
 * latest recorded check does not already say the same. Pure.
 */
export function newlyBad(roster: GatewayRoster, limits: FlowLimitRow[], latest: LatestCheck[], now: number): AccountProblem[] {
  const last = new Map(latest.map((row) => [`${row.provider}/${row.account}`, row]));
  const flagged = new Map(limits.filter((row) => row.state === 'flagged').map((row) => [row.account, row]));
  const out: AccountProblem[] = [];
  for (const [provider, entry] of Object.entries(roster.providers)) {
    for (const account of entry.accounts) {
      const flag = provider === 'flow' ? flagged.get(account.id) : undefined;
      const state = flag ? 'flagged' : account.signed_out ? 'signed_out' : null;
      if (!state) continue;
      const before = last.get(`${provider}/${account.id}`);
      if (before?.state === state) continue;
      if (before && FINE.has(before.state) && now - before.checkedAt.getTime() < FRESH_FINE_MS) continue;
      const detail = flag
        ? `Flow flagged it${flag.flag_reason ? ` (${flag.flag_reason})` : ''} — benched until ${flag.flagged_until ?? 'later'}.`
        : `Found signed out while working${account.detail ? `: ${account.detail}` : ''}.`;
      out.push({ provider, account: account.id, email: account.email ?? null, state, detail });
    }
  }
  return out;
}

/**
 * The accounts whose latest check says signed out or flagged but that are
 * working again — unflagged on the gateway, its bench over, signed in by some
 * path that recorded nothing. The watch recorded only accounts going bad, so a
 * recovery never reached the phone or the Overview. Pure.
 */
export function newlyFine(roster: GatewayRoster, limits: FlowLimitRow[], latest: LatestCheck[]): Array<{ provider: string; account: string; email: string | null }> {
  const last = new Map(latest.map((row) => [`${row.provider}/${row.account}`, row]));
  const flagged = new Set(limits.filter((row) => row.state === 'flagged').map((row) => row.account));
  const out: Array<{ provider: string; account: string; email: string | null }> = [];
  for (const [provider, entry] of Object.entries(roster.providers)) {
    for (const account of entry.accounts) {
      const before = last.get(`${provider}/${account.id}`);
      if (!before || (before.state !== 'signed_out' && before.state !== 'flagged')) continue;
      if (provider === 'flow' && flagged.has(account.id)) continue;
      // A Google login is only back when Google says so — a probe, a sign-in,
      // a finished render. The roster reads a jar Google has signed out as
      // ready (nova, 2026-10-18: sixteen such profiles).
      if (before.state === 'signed_out' && GOOGLE_FAMILY.has(provider)) continue;
      // Only an account the gateway reads as plainly working: a verdict, an
      // expiry in the detail or a cooldown all say it is not back yet.
      if (accountProblemOf(account) !== 'ok' || !account.ready) continue;
      out.push({ provider, account: account.id, email: account.email ?? null });
    }
  }
  return out;
}

/** How long Flow must stay short of accounts, with work waiting, before anyone is told. */
export const CAPACITY_LOW_FOR_MS = 15 * 60_000;

export interface FlowCapacityLow {
  usable: number;
  /** Accounts that could serve at all — not benched by Flow. */
  total: number;
  queued: number;
  unusable: Array<{ account: string; email: string | null; reason: string }>;
}

export interface FlowLimitsDoc {
  usable_accounts?: number;
  queued?: number;
  accounts?: Array<FlowLimitRow & { usable?: boolean; email?: string | null }>;
}

/**
 * Whether Flow has work waiting and almost no account to do it with: at most
 * a quarter of the accounts Flow has not benched (and never fewer than one).
 * What it cost not to know (nova, 2026-10-03): fourteen of nineteen accounts
 * out after their browsers were OOM-killed at launch, a film's shots queued
 * for nine hours on the last one, and `/health` answering `ok` throughout.
 * Pure; the caller decides how long it must hold.
 */
export function flowCapacityLow(limits: FlowLimitsDoc, roster: GatewayRoster | null): FlowCapacityLow | null {
  const queued = limits.queued ?? 0;
  const accounts = limits.accounts ?? [];
  if (queued <= 0 || accounts.length === 0) return null;
  const candidates = accounts.filter((row) => row.state !== 'flagged');
  const usable = limits.usable_accounts ?? accounts.filter((row) => row.usable).length;
  if (usable > Math.max(1, Math.floor(candidates.length / 4))) return null;
  const details = new Map((roster?.providers['flow']?.accounts ?? []).map((account) => [account.id, account]));
  const unusable = candidates
    .filter((row) => row.usable === false)
    .map((row) => {
      const account = details.get(row.account);
      const reason = (account?.detail ?? (account?.cooling ? 'cooling' : account?.signed_out ? 'signed out' : 'not ready')).split('\n')[0]!;
      return { account: row.account, email: row.email ?? account?.email ?? null, reason: reason.slice(0, 160) };
    });
  return { usable, total: candidates.length, queued, unusable };
}

export interface AccountWatchDeps {
  prisma: Pick<PrismaClient, 'accountCheck'>;
  vault: CredentialVault | null;
  http: HttpClient;
  /** Newly bad accounts — the phone's push and Discord, deduplicated there. */
  report: (problems: AccountProblem[]) => Promise<void>;
  /** Flow short of accounts with work waiting, for `CAPACITY_LOW_FOR_MS` — deduplicated there. */
  capacityLow?: (low: FlowCapacityLow, gateway: string) => Promise<void>;
}

/**
 * Between nightly checks, the gateway learns about accounts by using them: a
 * Flow run that meets a signed-out profile marks it on the pool and walks on
 * (docs/flow-accounts.md). Nothing recorded that, so the phone's count — read
 * from the checks — stayed at last night's number. Every five minutes this
 * reads the roster and the Flow budget (both cached reads, no browser) and
 * records each newly bad account as a `live-…` check row.
 */
export function createAccountWatch(deps: AccountWatchDeps) {
  let lastAt = 0;
  let running = false;
  // Per gateway: since when Flow has been short of accounts with work waiting.
  const lowSince = new Map<string, number>();

  async function run(now: Date): Promise<void> {
    const runId = `live-${now.toISOString()}`;
    const found: AccountProblem[] = [];
    for (const { id, name, gateway } of await gatewaysOf(deps.vault!)) {
      const roster = await gatewayGet<GatewayRoster>(deps.http, gateway, '/admin/sessions/accounts', { timeoutMs: 120_000 }).catch((error: unknown) => {
        logger.debug('Could not read the gateway roster', { gateway: name, error: String(error) });
        return null;
      });
      if (!roster) continue;
      const limits = await gatewayGet<FlowLimitsDoc>(deps.http, gateway, '/flow/v1/limits', { timeoutMs: 30_000 }).catch(() => null);
      const low = limits ? flowCapacityLow(limits, roster) : null;
      if (!low) lowSince.delete(id);
      else {
        const since = lowSince.get(id) ?? now.getTime();
        lowSince.set(id, since);
        if (now.getTime() - since >= CAPACITY_LOW_FOR_MS) {
          logger.warn('Flow is short of usable accounts', { gateway: name, usable: low.usable, total: low.total, queued: low.queued });
          await deps.capacityLow?.(low, name).catch(() => undefined);
        }
      }
      const latest = await deps.prisma.accountCheck.findMany({
        where: { credentialId: id, provider: { not: '_run' }, checkedAt: { gte: new Date(now.getTime() - 8 * 86_400_000) } },
        orderBy: { checkedAt: 'desc' },
        distinct: ['provider', 'account'],
        select: { provider: true, account: true, state: true, checkedAt: true },
      });
      for (const back of newlyFine(roster, limits?.accounts ?? [], latest)) {
        await deps.prisma.accountCheck
          .create({ data: { runId, credentialId: id, provider: back.provider, account: back.account, email: back.email, state: 'ok', detail: LIVE_RECOVERY } })
          .catch(() => undefined);
      }
      for (const problem of newlyBad(roster, limits?.accounts ?? [], latest, now.getTime())) {
        await deps.prisma.accountCheck
          .create({ data: { runId, credentialId: id, provider: problem.provider, account: problem.account, email: problem.email, state: problem.state, detail: problem.detail?.slice(0, 1000) ?? null } })
          .catch(() => undefined);
        found.push(problem);
      }
    }
    if (found.length > 0) {
      logger.info('Accounts went bad since the last check', { count: found.length });
      await deps.report(found).catch(() => undefined);
    }
  }

  return {
    /** Call every tick; reads at most every five minutes, in the background. */
    tick(now = new Date()): boolean {
      if (running || !deps.vault || now.getTime() - lastAt < WATCH_INTERVAL_MS) return false;
      lastAt = now.getTime();
      running = true;
      void run(now)
        .catch((error: unknown) => logger.warn('Account watch failed', { error: String(error) }))
        .finally(() => {
          running = false;
        });
      return true;
    },
  };
}
