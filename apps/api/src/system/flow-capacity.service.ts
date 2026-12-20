import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { laneSlotsFor, type FlowAccountCapacity, type FlowCapacityDto } from '@homelab/shared';
import { readAccounts, readFlowLimits, type FlowLimitsBody } from '@homelab/gateway-providers';
import { PrismaService } from '../prisma/prisma.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { fetchClient } from '../credentials/credential-tests.js';

/**
 * Flow's video capacity, for the System page (docs/flow-throughput.md).
 *
 * Two sources, deliberately kept apart by cost. `GET /flow/v1/limits` is the
 * gateway's own pacing state, answered from memory in milliseconds — that is
 * what the panel polls. A credit balance is a browser page per account,
 * minutes for three accounts and a 524 behind the tunnel if it runs long,
 * so it is read only when asked and the last answer is kept with its time.
 *
 * "Consumed" is the lab's own history: completed Flow jobs, attributed to the
 * account the gateway named. That is what the lab actually spent, whatever
 * the gateway's batch counters say — they reset every rest.
 */
@Injectable()
export class FlowCapacityService {
  private readonly log = new Logger(FlowCapacityService.name);
  private readonly credits = new Map<string, CreditRead>();
  private readonly reading = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly credentials: CredentialsService,
  ) {}

  /** One picture per api-wrapper credential that has a Flow lane open. */
  async read(): Promise<FlowCapacityDto[]> {
    const rows = await this.credentials.list('api-wrapper');
    const open = rows.filter((row) => laneSlotsFor(row, 'flow') > 0);
    if (open.length === 0) return [];

    const [lastHour, today] = await Promise.all([this.completedSince(3_600_000), this.completedSince(startOfToday())]);

    return Promise.all(
      open.map(async (row) => {
        const gateway = await this.gatewayOf(row.id);
        // A gateway that is away is the panel's ordinary weather, not a
        // fault in this request: the tunnel drops, the desktop sleeps. It
        // used to throw here, and the System page's poll 500'd every few
        // seconds for as long as the outage lasted (nova, 2026-09-18, `530
        // for flow/v1/limits`). Every field of the limits body is optional,
        // so an empty one is an honest "not read" and `describe` defaults
        // the rest; `reachable: false` is what tells the panel to say so.
        try {
          const limits = await readFlowLimits({ http: fetchClient(), signal: AbortSignal.timeout(25_000) }, gateway);
          return this.describe(row, limits, lastHour, today);
        } catch (cause) {
          this.log.warn(`Flow limits not read for ${row.name}: ${(cause as Error).message}`);
          return { ...this.describe(row, {}, lastHour, today), reachable: false };
        }
      }),
    );
  }

  /**
   * The slow read, started rather than awaited: every account's credit
   * balance is a browser page each, minutes for three accounts and longer
   * while they are rendering — past the tunnel's 100 s. So the request
   * returns the picture as it stands with `credits.pending`, the read goes on
   * in the background, and the next poll carries the balance. A read the
   * gateway cut short is tried again: its own scrape finishes regardless and
   * the retry is answered from its cache.
   */
  async readCredits(credentialId: string): Promise<FlowCapacityDto> {
    const row = (await this.credentials.list('api-wrapper')).find((entry) => entry.id === credentialId);
    if (!row) throw new NotFoundException(`Credential ${credentialId} is not an api-wrapper credential`);
    if (!this.reading.has(row.id)) {
      this.reading.add(row.id);
      void this.scrapeCredits(row.id, row.name).finally(() => this.reading.delete(row.id));
    }
    const gateway = await this.gatewayOf(row.id);
    const limits = await readFlowLimits({ http: fetchClient(), signal: AbortSignal.timeout(25_000) }, gateway);
    const [lastHour, today] = await Promise.all([this.completedSince(3_600_000), this.completedSince(startOfToday())]);
    return this.describe(row, limits, lastHour, today);
  }

  private async scrapeCredits(id: string, name: string): Promise<void> {
    const gateway = await this.gatewayOf(id);
    for (let attempt = 1; attempt <= CREDIT_READ_ATTEMPTS; attempt += 1) {
      try {
        const roster = await readAccounts({ http: fetchClient(), signal: AbortSignal.timeout(CREDIT_READ_TIMEOUT_MS) }, gateway, 'flow');
        this.credits.set(id, {
          total: roster.total_credits ?? null,
          complete: roster.credits_complete ?? true,
          readAt: new Date().toISOString(),
          byAccount: new Map((roster.accounts ?? []).map((account) => [account.id ?? '', account.credits ?? null])),
        });
        return;
      } catch (cause) {
        this.log.warn(`Flow credits, attempt ${attempt} through ${name}: ${(cause as Error).message}`);
        if (attempt < CREDIT_READ_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, CREDIT_RETRY_DELAY_MS));
      }
    }
    // Kept as "not read" rather than thrown: the panel still has the fast
    // half, and the log says why the slow half is missing.
    this.credits.set(id, { total: null, complete: false, readAt: new Date().toISOString(), byAccount: new Map() });
  }

  private async gatewayOf(id: string): Promise<{ baseUrl: string; apiKey: string }> {
    const values = await this.credentials.resolve(id, 'api-wrapper');
    return { baseUrl: (values['baseUrl'] ?? '').replace(/\/+$/, ''), apiKey: values['apiKey'] ?? '' };
  }

  private describe(
    row: { id: string; name: string },
    limits: FlowLimitsBody,
    lastHour: Map<string, number>,
    today: Map<string, number>,
  ): FlowCapacityDto {
    const credits = this.credits.get(row.id);
    const render = limits.render_seconds_estimate ?? 180;
    const accounts: FlowAccountCapacity[] = (limits.accounts ?? []).map((account) => {
      const id = account.account ?? '';
      return {
        account: id,
        email: account.email ?? null,
        state: account.state ?? 'unknown',
        usable: account.usable ?? false,
        completedLastHour: lastHour.get(id) ?? 0,
        completedToday: today.get(id) ?? 0,
        ...latestCredits(account, credits),
      };
    });
    const balances = creditTotal(accounts, credits);
    const usable = limits.usable_accounts ?? accounts.filter((account) => account.usable).length;
    return {
      credentialId: row.id,
      credentialName: row.name,
      renderSecondsEstimate: render,
      usableAccounts: usable,
      remainingNow: limits.remaining_now ?? 0,
      queued: limits.queued ?? 0,
      rendering: Array.isArray(limits.rendering) ? limits.rendering.length : (limits.rendering ?? 0),
      estimatedPerHour: estimatedPerHour({ render, usable }),
      completedLastHour: sum(lastHour),
      completedToday: sum(today),
      accounts,
      credits: balances || this.reading.has(row.id) ? { ...(balances ?? { total: null, complete: false, readAt: null }), pending: this.reading.has(row.id) } : null,
      readAt: new Date().toISOString(),
      reachable: true,
    };
  }

  /** Completed Flow clips since a moment, by the account the gateway named. */
  private async completedSince(since: number | Date): Promise<Map<string, number>> {
    const from = since instanceof Date ? since : new Date(Date.now() - since);
    const jobs = await this.prisma.client.job.findMany({
      where: { toolId: { startsWith: 'apiwrapper.flow.' }, status: 'COMPLETED', finishedAt: { gte: from } },
      select: { metadata: true },
    });
    const counts = new Map<string, number>();
    for (const job of jobs) {
      const account = (job.metadata as { account?: unknown } | null)?.account;
      const key = typeof account === 'string' ? account : '?';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }
}

interface CreditRead {
  total: number | null;
  complete: boolean;
  readAt: string;
  byAccount: Map<string, number | null>;
}

/** Three tries at 150 s: a scrape the tunnel cut at 100 s still completes on the gateway, and the retry reads its cache. */
const CREDIT_READ_ATTEMPTS = 3;
const CREDIT_READ_TIMEOUT_MS = 150_000;
const CREDIT_RETRY_DELAY_MS = 20_000;

/**
 * Sustained clips per hour the pacing allows: for each usable account, one
 * batch's clips over the time a batch takes — its renders, the pauses between
 * them, and the rest after. Measured runs come in above this (docs/flow-throughput.md)
 * because a fresh account renders faster than the gateway's estimate.
 */
/**
 * One account's balance: the newer of the gateway's own record (read before
 * and after every clip, kept across its restarts) and the last manual read.
 * Since every manual read also lands in the gateway's record, this only
 * matters until the next limits poll — but a stale manual figure must never
 * hide the one the gateway saw after a render.
 */
export function latestCredits(
  account: { account?: string; credits?: number | null; credits_at?: string | null },
  manual: { readAt: string; byAccount: Map<string, number | null> } | undefined,
): { credits: number | null; creditsAt: string | null } {
  const auto = typeof account.credits === 'number' ? { credits: account.credits, creditsAt: account.credits_at ?? null } : null;
  const read = manual?.byAccount.get(account.account ?? '');
  const byHand = typeof read === 'number' ? { credits: read, creditsAt: manual!.readAt } : null;
  if (!auto) return byHand ?? { credits: null, creditsAt: null };
  if (!byHand) return auto;
  return Date.parse(byHand.creditsAt) > Date.parse(auto.creditsAt ?? '') ? byHand : auto;
}

/**
 * The header's total: every known balance, summed. `complete` when every
 * usable account has one — an unusable account's balance is not capacity.
 * Null when nothing has ever been read.
 */
export function creditTotal(
  accounts: { usable: boolean; credits: number | null; creditsAt?: string | null }[],
  manual: { readAt: string; complete: boolean } | undefined,
): { total: number | null; complete: boolean; readAt: string | null } | null {
  const known = accounts.filter((account) => account.credits !== null);
  if (known.length === 0) return manual ? { total: null, complete: false, readAt: manual.readAt } : null;
  const stamps = known.map((account) => account.creditsAt).filter((at): at is string => Boolean(at));
  return {
    total: known.reduce((sum, account) => sum + (account.credits ?? 0), 0),
    complete: accounts.every((account) => !account.usable || account.credits !== null),
    // By instant, not by string: the gateway writes `+00:00`, the API `Z`.
    readAt: stamps.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? manual?.readAt ?? null,
  };
}

/** Clips an hour when every usable account renders back to back - there is no pacing. */
export function estimatedPerHour(input: { render: number; usable: number }): number {
  if (input.usable <= 0 || input.render <= 0) return 0;
  return Math.round((3_600 / input.render) * input.usable * 10) / 10;
}

function sum(counts: Map<string, number>): number {
  let total = 0;
  for (const value of counts.values()) total += value;
  return total;
}

function startOfToday(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}
