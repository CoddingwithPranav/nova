import type { PrismaClient } from '@homelab/db';
import type { CredentialVault } from '@homelab/credentials';
import { isInconclusiveCheck, type GatewayRoster, type GenerationSettings } from '@homelab/shared';
import type { HttpClient } from '@homelab/tool-sdk';
import { createLogger } from './logger.js';

const logger = createLogger('account-check');

/**
 * Cheapest first: Gemini is plain HTTP on the same Google jar Flow reads.
 * Facebook and TikTok Ads joined on 2026-10-18 — never checked, their rows
 * read "not checked" for ever. YouTube is not walked: it signs in with the
 * Google login Flow and Gemini already prove (`shareGoogleLogin`).
 */
const ORDER = ['gemini', 'flow', 'chatgpt', 'qwen', 'facebook', 'tiktok-ads'] as const;
/** States that need nobody. */
export const FINE = new Set(['ok', 'signed_in', 'busy', 'unverified']);

export type Gateway = { baseUrl: string; apiKey: string };
export type GatewayRequestInit = { method?: string; body?: unknown; timeoutMs?: number };

/** One call to a gateway's admin surface with its key; throws on a non-2xx. */
export async function gatewayGet<T>(http: HttpClient, gateway: Gateway, path: string, init: GatewayRequestInit = {}): Promise<T> {
  const response = await http.request(`${gateway.baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'x-api-key': gateway.apiKey, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    timeoutMs: init.timeoutMs ?? 60_000,
    maxResponseBytes: 2 * 1024 * 1024,
  });
  const text = (response.body ?? Buffer.alloc(0)).toString('utf8');
  if (response.status >= 400) throw new Error(`${path} answered ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

/** Every api-wrapper credential's address and key; one that will not open is skipped. */
export async function gatewaysOf(vault: CredentialVault): Promise<Array<{ id: string; name: string; gateway: Gateway }>> {
  const rows = await vault.list('api-wrapper').catch(() => []);
  const out: Array<{ id: string; name: string; gateway: Gateway }> = [];
  for (const credential of rows) {
    try {
      const secrets = await vault.resolve(credential.id, 'api-wrapper');
      const gateway = { baseUrl: (secrets['baseUrl'] ?? '').trim().replace(/\/+$/, ''), apiKey: (secrets['apiKey'] ?? '').trim() };
      if (gateway.baseUrl) out.push({ id: credential.id, name: credential.name, gateway });
    } catch {
      /* a credential that will not open is not a gateway to read */
    }
  }
  return out;
}

export interface AccountProblem {
  provider: string;
  account: string;
  email: string | null;
  state: string;
  detail: string | null;
}

export interface AccountCheckDeps {
  prisma: Pick<PrismaClient, 'accountCheck'>;
  vault: CredentialVault | null;
  http: HttpClient;
  /** One summary when the pass ends with problems — Discord, and the phone. */
  report: (problems: AccountProblem[], checked: number) => Promise<void>;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/**
 * The nightly account check (docs/flow-accounts.md): every gateway account,
 * one at a time with a few jittered minutes between browser accounts, asked
 * read-only whether it is still signed in — the gateway's probe never renews,
 * because renewing rotates the session and signs the user's own copy out.
 * Flagged Flow accounts are read from the budget, not probed.
 *
 * Runs in the background once the configured local hour arrives, gated on the
 * last *attempt* (a marker row written first), so a pass that dies is not
 * retried every tick (CLAUDE.md, daily jobs).
 */
export function createAccountChecker(deps: AccountCheckDeps) {
  let running = false;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = deps.random ?? Math.random;

  const get = <T,>(gateway: Gateway, path: string, init: GatewayRequestInit = {}) => gatewayGet<T>(deps.http, gateway, path, init);

  async function run(runId: string): Promise<void> {
    const gateways = deps.vault ? await deps.vault.list('api-wrapper').catch(() => []) : [];
    const problems: AccountProblem[] = [];
    let checked = 0;
    for (const credential of gateways) {
      let gateway: { baseUrl: string; apiKey: string };
      try {
        const secrets = await deps.vault!.resolve(credential.id, 'api-wrapper');
        gateway = { baseUrl: (secrets['baseUrl'] ?? '').trim().replace(/\/+$/, ''), apiKey: (secrets['apiKey'] ?? '').trim() };
        if (!gateway.baseUrl) continue;
      } catch {
        continue;
      }
      const roster = await get<GatewayRoster>(gateway, '/admin/sessions/accounts').catch((error: unknown) => {
        logger.warn('Could not read the gateway roster', { gateway: credential.name, error: String(error) });
        return null;
      });
      if (!roster) continue;
      const flags = new Map<string, string | null>();
      const limits = await get<{ accounts?: Array<{ account: string; state: string; flagged_until?: string | null }> }>(gateway, '/flow/v1/limits', { timeoutMs: 30_000 }).catch(() => null);
      for (const row of limits?.accounts ?? []) if (row.state === 'flagged') flags.set(row.account, row.flagged_until ?? null);

      walk: for (const provider of ORDER) {
        const accounts = roster.providers[provider]?.accounts ?? [];
        for (const account of accounts) {
          let state = 'error';
          let detail: string | null;
          let unreachable = false;
          if (provider === 'flow' && flags.has(account.id)) {
            state = 'flagged';
            detail = `Flow flagged it ("unusual activity") — benched until ${flags.get(account.id) ?? 'later'}.`;
          } else {
            try {
              const answer = await get<{ verdict?: string; detail?: string | null }>(gateway, '/admin/sessions/probe', { method: 'POST', body: { provider, account: account.id }, timeoutMs: 100_000 });
              state = answer.verdict ?? 'error';
              detail = answer.detail ?? null;
            } catch (error) {
              detail = error instanceof Error ? error.message : String(error);
              // A refused connection or a lookup failure is the gateway being
              // away (a restart, a deploy), not this account: the rest of the
              // pass would only record the same fault against every account.
              unreachable = !/ answered \d{3}:/.test(detail);
            }
          }
          if (unreachable) {
            logger.warn('The gateway stopped answering; ending this pass', { gateway: credential.name, detail });
            break walk;
          }
          // Nothing was learnt; recording it would only hide the last real answer.
          if (isInconclusiveCheck(state, detail)) {
            await sleep(provider === 'gemini' ? 20_000 : 60_000);
            continue;
          }
          checked += 1;
          await deps.prisma.accountCheck
            .create({ data: { runId, credentialId: credential.id, provider, account: account.id, email: account.email ?? null, state, detail: detail?.slice(0, 1000) ?? null } })
            .catch(() => undefined);
          if (!FINE.has(state)) problems.push({ provider, account: account.id, email: account.email ?? null, state, detail });
          // A browser account costs a page load: space them like a person
          // would, jittered. Gemini is plain HTTP and needs little.
          const base = provider === 'gemini' ? 20_000 : 120_000 + random() * 180_000;
          await sleep(provider === 'gemini' ? base * (0.5 + random()) : base);
        }
      }
    }
    logger.info('Account check finished', { checked, problems: problems.length });
    if (problems.length > 0) await deps.report(problems, checked).catch(() => undefined);
  }

  return {
    get running() {
      return running;
    },
    /** Call every tick; starts the pass in the background when it is due. */
    async tick(settings: GenerationSettings, now = new Date()): Promise<boolean> {
      if (running || !settings.accountCheckEnabled || !deps.vault) return false;
      if (hourIn(settings.timeZone, now) !== settings.accountCheckHour) return false;
      // Only a pass's own marker: a Check now from the dashboard writes rows
      // too, and one pressed at 01:55 must not cancel the 02:00 pass.
      const last = await deps.prisma.accountCheck
        .findFirst({ where: { provider: '_run' }, orderBy: { checkedAt: 'desc' }, select: { checkedAt: true } })
        .catch(() => null);
      if (last && now.getTime() - last.checkedAt.getTime() < 20 * 3_600_000) return false;
      const runId = `check-${now.toISOString()}`;
      // The attempt marker: written before any work, so a pass that dies
      // still counts as tonight's.
      await deps.prisma.accountCheck
        .create({ data: { runId, credentialId: '', provider: '_run', account: '_run', state: 'started' } })
        .catch(() => undefined);
      running = true;
      void run(runId)
        .catch((error: unknown) => logger.warn('Account check failed', { error: String(error) }))
        .finally(() => {
          running = false;
        });
      return true;
    },
  };
}

/** The local hour (0–23) in a time zone. */
export function hourIn(timeZone: string, at: Date): number {
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(at);
  return Number(hour) % 24;
}
