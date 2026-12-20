import type { CredentialVault } from '@homelab/credentials';
import type { PrismaClient } from '@homelab/db';
import {
  accountStatusRows,
  afterOutcome,
  autoFor,
  resolveLabSettings,
  outcomeOfVerdict,
  type AccountCheckLike,
  type AccountStatusRow,
  type FlowLimitLike,
  type GatewayRoster,
  type PlatformEvent,
  type RecoveryRecordLike,
  type RecoverySettings,
  type RecoveryState,
} from '@homelab/shared';
import type { HttpClient } from '@homelab/tool-sdk';
import { gatewayGet, gatewaysOf, type Gateway } from './account-check.js';
import { createLogger } from './logger.js';

const logger = createLogger('account-recovery');

/** The gateway's probe answers for itself within 75 s; this is the outer bound. */
const PROBE_TIMEOUT_MS = 110_000;

/**
 * Automatic account checks — the planning half (docs/account-recovery.md).
 *
 * Pure, so the rules are tested without a gateway: given one gateway's status
 * rows and the stored check records, which records move this tick and which
 * one account (at most) is re-checked with the read-only probe.
 */

export interface RecordChange {
  provider: string;
  account: string;
  data: Partial<Pick<RecoveryRecordLike, 'state' | 'attempts' | 'nextAttemptAt' | 'lastStep' | 'lastDetail' | 'recoveredAt'>>;
}

export interface CheckPlan {
  changes: RecordChange[];
  probe: AccountStatusRow | null;
}

const SETTLED: ReadonlySet<RecoveryState> = new Set(['idle', 'recovered']);
/** Longer than any probe: a `running` record older than this was left by a restart. */
export const STALE_RUN_MS = 10 * 60_000;
const PROBLEM = new Set(['signed_out', 'flagged', 'problem']);

export function planChecks(rows: AccountStatusRow[], records: RecoveryRecordLike[], now = Date.now()): CheckPlan {
  const byKey = new Map(records.map((r) => [`${r.provider}/${r.account}`, r]));
  const changes: RecordChange[] = [];
  let pick: { row: AccountStatusRow; last: number } | null = null;

  for (const row of rows) {
    if (!row.recoverable) continue;
    const record = byKey.get(`${row.provider}/${row.account}`);

    // Working again: settle the record so the next problem starts a fresh count.
    if (!PROBLEM.has(row.state)) {
      if (record && !SETTLED.has(record.state)) {
        changes.push({
          provider: row.provider,
          account: row.account,
          data: { state: 'recovered', attempts: 0, nextAttemptAt: null, recoveredAt: new Date(now).toISOString(), lastDetail: 'Working again' },
        });
      }
      continue;
    }
    if (!row.auto || record?.state === 'needs_person') continue;
    // A check the worker was restarted in the middle of is abandoned, not running for ever.
    if (record?.state === 'running' && record.lastAttemptAt && now - Date.parse(record.lastAttemptAt) < STALE_RUN_MS) continue;

    // A bench lifts by itself; nothing is ever sent to a benched account.
    if (row.state === 'flagged') {
      if (record?.state !== 'waiting' || record.nextAttemptAt !== row.until) {
        changes.push({
          provider: row.provider,
          account: row.account,
          data: { state: 'waiting', attempts: 0, nextAttemptAt: row.until, lastStep: 'bench', lastDetail: 'Benched by Flow; comes back by itself' },
        });
      }
      continue;
    }

    const dueAt = record?.nextAttemptAt ? Date.parse(record.nextAttemptAt) : 0;
    if (dueAt > now) continue;
    const last = record?.lastAttemptAt ? Date.parse(record.lastAttemptAt) : 0;
    if (!pick || last < pick.last) pick = { row, last };
  }
  return { changes, probe: pick?.row ?? null };
}

// ── the tick ────────────────────────────────────────────────────────────────

export interface RecoveryStore {
  list(credentialId: string): Promise<RecoveryRecordLike[]>;
  save(credentialId: string, provider: string, account: string, data: RecordChange['data'] & { lastAttemptAt?: string }): Promise<void>;
}

export interface CheckSource {
  gateways(): Promise<Array<{ id: string; name: string }>>;
  /** Status rows for one gateway, built with the stored records (no browser). */
  rows(credentialId: string, settings: RecoverySettings, records: RecoveryRecordLike[]): Promise<AccountStatusRow[] | null>;
  idle(credentialId: string): Promise<boolean>;
  /** The gateway's read-only probe — the same one Check now uses. */
  probe(credentialId: string, provider: string, account: string): Promise<{ verdict: string; detail?: string | null }>;
  /** Kept with the checks, so every surface's standing follows the re-check. */
  recordCheck(credentialId: string, provider: string, account: string, verdict: string, detail: string | null): Promise<void>;
}

export interface AccountRecoveryDeps {
  store: RecoveryStore;
  source: CheckSource;
  publish: (event: PlatformEvent) => Promise<void>;
  /** The phone, once per account when a re-check says it needs a person. */
  notify: (row: AccountStatusRow, detail: string) => Promise<void>;
}

export function createAccountRecovery(deps: AccountRecoveryDeps) {
  let running = false;

  async function announce(credentialId: string, provider: string, account: string, state: string): Promise<void> {
    await deps.publish({ type: 'account.status', credentialId, provider, account, state }).catch(() => undefined);
  }

  async function runOnce(settings: RecoverySettings, now: number): Promise<boolean> {
    let probed = false;
    for (const { id } of await deps.source.gateways()) {
      const records = await deps.store.list(id);
      const rows = await deps.source.rows(id, settings, records);
      if (!rows) continue;
      const plan = planChecks(rows, records, now);
      for (const change of plan.changes) {
        await deps.store.save(id, change.provider, change.account, change.data);
        await announce(id, change.provider, change.account, change.data.state ?? 'idle');
      }
      // One probe per tick across every gateway, and only when that gateway is free.
      if (probed || !plan.probe || !(await deps.source.idle(id))) continue;
      const row = plan.probe;
      const before = records.find((r) => r.provider === row.provider && r.account === row.account);
      await deps.store.save(id, row.provider, row.account, { state: 'running', lastAttemptAt: new Date(now).toISOString() });
      await announce(id, row.provider, row.account, 'running');
      probed = true;

      // The gateway not answering is the gateway's problem, never the account's.
      const answer = await deps.source.probe(id, row.provider, row.account).catch((error: unknown) => ({
        verdict: 'unreachable',
        detail: error instanceof Error ? error.message : String(error),
      }));
      const outcome = outcomeOfVerdict(answer.verdict, answer.detail);
      if (outcome.result !== 'busy') {
        await deps.source.recordCheck(id, row.provider, row.account, answer.verdict, answer.detail ?? null).catch(() => undefined);
      }
      const next = afterOutcome({ attempts: before?.attempts ?? 0 }, outcome, settings, now);
      await deps.store.save(id, row.provider, row.account, { ...next, lastAttemptAt: new Date(now).toISOString() });
      await announce(id, row.provider, row.account, next.state);
      if (next.state === 'needs_person' && before?.state !== 'needs_person') {
        await deps.notify(row, next.lastDetail ?? outcome.detail).catch(() => undefined);
      }
      logger.info('Re-checked an account', { provider: row.provider, account: row.account, verdict: answer.verdict, state: next.state });
    }
    return probed;
  }

  return {
    /** Call every minute under the leader lock. Never throws; one run at a time. */
    async tick(settings: RecoverySettings, now = Date.now()): Promise<boolean> {
      if (running) return false;
      running = true;
      try {
        return await runOnce(settings, now);
      } catch (error) {
        logger.warn('Automatic account checks failed', { error: error instanceof Error ? error.message : String(error) });
        return false;
      } finally {
        running = false;
      }
    },
  };
}

// ── the real store and gateway ──────────────────────────────────────────────

const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);

export function prismaRecoveryStore(prisma: Pick<PrismaClient, 'accountRecovery'>): RecoveryStore {
  return {
    async list(credentialId) {
      const rows = await prisma.accountRecovery.findMany({ where: { credentialId } });
      return rows.map((row) => ({
        credentialId: row.credentialId,
        provider: row.provider,
        account: row.account,
        auto: row.auto,
        state: row.state as RecoveryState,
        attempts: row.attempts,
        nextAttemptAt: iso(row.nextAttemptAt),
        lastAttemptAt: iso(row.lastAttemptAt),
        lastStep: row.lastStep,
        lastDetail: row.lastDetail,
        recoveredAt: iso(row.recoveredAt),
      }));
    },
    async save(credentialId, provider, account, data) {
      const fields = {
        ...(data.state !== undefined ? { state: data.state } : {}),
        ...(data.attempts !== undefined ? { attempts: data.attempts } : {}),
        ...(data.nextAttemptAt !== undefined ? { nextAttemptAt: data.nextAttemptAt ? new Date(data.nextAttemptAt) : null } : {}),
        ...(data.lastAttemptAt !== undefined ? { lastAttemptAt: new Date(data.lastAttemptAt) } : {}),
        ...(data.lastStep !== undefined ? { lastStep: data.lastStep } : {}),
        ...(data.lastDetail !== undefined ? { lastDetail: data.lastDetail?.slice(0, 1000) ?? null } : {}),
        ...(data.recoveredAt !== undefined ? { recoveredAt: data.recoveredAt ? new Date(data.recoveredAt) : null } : {}),
      };
      await prisma.accountRecovery.upsert({
        where: { credentialId_provider_account: { credentialId, provider, account } },
        create: { credentialId, provider, account, ...fields },
        update: fields,
      });
    },
  };
}

export function gatewayCheckSource(deps: {
  prisma: Pick<PrismaClient, 'accountCheck'>;
  vault: CredentialVault;
  http: HttpClient;
}): CheckSource {
  const gateways = new Map<string, Gateway>();
  const gatewayOf = (id: string): Gateway => {
    const gateway = gateways.get(id);
    if (!gateway) throw new Error(`No gateway ${id}`);
    return gateway;
  };
  return {
    async gateways() {
      const found = await gatewaysOf(deps.vault);
      gateways.clear();
      for (const g of found) gateways.set(g.id, g.gateway);
      return found.map(({ id, name }) => ({ id, name }));
    },
    async rows(credentialId, settings, records) {
      const gateway = gatewayOf(credentialId);
      const roster = await gatewayGet<GatewayRoster>(deps.http, gateway, '/admin/sessions/accounts', { timeoutMs: 60_000 }).catch(() => null);
      if (!roster) return null;
      const limits = await gatewayGet<{ accounts?: FlowLimitLike[] }>(deps.http, gateway, '/flow/v1/limits', { timeoutMs: 30_000 }).catch(() => null);
      const latest = await deps.prisma.accountCheck.findMany({
        where: { credentialId, provider: { not: '_run' }, checkedAt: { gte: new Date(Date.now() - 8 * 86_400_000) } },
        orderBy: { checkedAt: 'desc' },
        distinct: ['provider', 'account'],
        select: { provider: true, account: true, state: true, detail: true, checkedAt: true },
      });
      const checks: AccountCheckLike[] = latest.map((c) => ({ ...c, checkedAt: c.checkedAt.toISOString() }));
      return accountStatusRows(credentialId, roster, limits?.accounts, checks, Date.now(), { settings, records });
    },
    async idle(credentialId) {
      const answer = await gatewayGet<{ idle?: boolean }>(deps.http, gatewayOf(credentialId), '/admin/idle', { timeoutMs: 20_000 }).catch(() => null);
      return answer?.idle === true;
    },
    async probe(credentialId, provider, account) {
      return gatewayGet<{ verdict: string; detail?: string | null }>(deps.http, gatewayOf(credentialId), '/admin/sessions/probe', {
        method: 'POST',
        body: { provider, account },
        timeoutMs: PROBE_TIMEOUT_MS,
      });
    },
    async recordCheck(credentialId, provider, account, verdict, detail) {
      await deps.prisma.accountCheck.create({
        data: { runId: `auto-${new Date().toISOString()}`, credentialId, provider, account, state: verdict, detail: detail?.slice(0, 1000) ?? null },
      });
    },
  };
}

/**
 * The problems no automatic check will look at — Auto off for the account or
 * its provider, or a provider the lab cannot probe. Those are told at once;
 * the rest wait for a re-check to confirm them.
 */
export async function unwatched<T extends { provider: string; account: string }>(
  prisma: Pick<PrismaClient, 'labSetting' | 'accountRecovery'>,
  problems: T[],
): Promise<T[]> {
  if (problems.length === 0) return problems;
  const settings = resolveLabSettings(await prisma.labSetting.findMany({ where: { key: 'recovery' } }).catch(() => [])).recovery;
  const overrides = await prisma.accountRecovery
    .findMany({ where: { OR: problems.map((p) => ({ provider: p.provider, account: p.account })) }, select: { provider: true, account: true, auto: true } })
    .catch(() => []);
  const byKey = new Map(overrides.map((o) => [`${o.provider}/${o.account}`, o]));
  return problems.filter((p) => !autoFor(settings, p.provider, byKey.get(`${p.provider}/${p.account}`)));
}
