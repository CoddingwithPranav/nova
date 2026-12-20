import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import {
  accountStatusOf,
  accountStatusRows,
  signedInProviders,
  GOOGLE_FAMILY,
  afterOutcome,
  outcomeOfVerdict,
  resolveLabSettings,
  type AccountStatus,
  type AccountStatusRow,
  type RecoveryRecordLike,
  type RecoveryState,
} from '@homelab/shared';
import type {
  AddGatewayChannels,
  CreateGatewayChannel,
  CredentialDto,
  GatewayChannel,
  GatewayChannels,
  GatewayAccountCheck,
  GatewayImportResult,
  GatewayProvider,
  GatewayRestartable,
  GatewayRoster,
  GatewaySession,
  GatewaySessionVerdict,
  OpenGatewaySessionInput,
  VerifyPass,
} from '@homelab/shared';
import { CONFIG, type AppConfig } from '../config.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { QueueService } from '../queue/queue.service.js';
import { DockerService } from '../system/docker.service.js';
import { EventsService } from '../events/events.service.js';
import { ArtifactsService } from '../artifacts/artifacts.service.js';

/**
 * The API's side of the gateway's operator surface (`gateway/`,
 * `/admin/sessions/*`). Every call here is forwarded for one `api-wrapper`
 * credential, with its API key, after the controller has authenticated the
 * operator — the gateway never learns who the operator is, and the operator
 * never sees the gateway's key or a session's VNC token.
 *
 * Also seeds the credential for the gateway container on every start: the
 * deploy mints `GATEWAY_URL` and `GATEWAY_API_KEY`, and a row pointing at that
 * URL is created once if none exists. Never updated — the operator may have
 * tuned its lanes.
 */
/** `GET /flow/v1/limits`, the part the lab reads. */
export interface FlowLimits {
  usable_accounts: number;
  accounts: Array<{
    account: string;
    email: string | null;
    state: 'ready' | 'pausing' | 'resting' | 'busy' | 'flagged';
    usable: boolean;
    today?: number;
    resting_until: string | null;
    next_slot_at: string | null;
    flagged_until?: string | null;
    flag_reason?: string | null;
  }>;
}

@Injectable()
export class GatewayService implements OnApplicationBootstrap {
  private readonly log = new Logger(GatewayService.name);
  /** Display-session tokens the gateway handed out, by session id, for the VNC bridge. */
  private readonly sessionTokens = new Map<string, { credentialId: string; token: string }>();
  /** `provider/account` pairs being probed now: two probes on one profile is a browser lock. */
  private readonly checking = new Set<string>();
  /** The last account status, for the ten seconds three surfaces polling it may share it. */
  private statusCache: { at: number; value: Promise<AccountStatus> } | null = null;

  constructor(
    private readonly credentials: CredentialsService,
    private readonly queue: QueueService,
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly docker: DockerService,
    private readonly events: EventsService,
    private readonly artifacts: ArtifactsService,
  ) {}

  /** An account moved: the next status read goes to the gateway, and every open screen refreshes. */
  private changed(credentialId: string, provider: string, account: string, state: string | null = null): void {
    this.statusCache = null;
    this.events.emit({ type: 'account.status', credentialId, provider, account, state });
  }

  /**
   * The nightly account check (docs/flow-accounts.md): each account's latest
   * answer, the ones needing a person first, and when the pass last started.
   */
  async accountChecks(): Promise<{ lastRunAt: string | null; accounts: Array<{ provider: string; account: string; email: string | null; state: string; detail: string | null; checkedAt: string; credentialId: string }> }> {
    const since = new Date(Date.now() - 8 * 86_400_000);
    const rows = await this.prisma.client.accountCheck.findMany({ where: { checkedAt: { gte: since } }, orderBy: { checkedAt: 'desc' }, take: 2000 });
    const run = rows.find((row) => row.provider === '_run');
    const latest = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      if (row.provider === '_run') continue;
      const key = `${row.provider}/${row.account}`;
      if (!latest.has(key)) latest.set(key, row);
    }
    const fine = new Set(['ok', 'signed_in', 'busy', 'unverified']);
    const accounts = [...latest.values()]
      .sort((a, b) => Number(fine.has(a.state)) - Number(fine.has(b.state)) || a.provider.localeCompare(b.provider))
      .map((row) => ({ provider: row.provider, account: row.account, email: row.email, state: row.state, detail: row.detail, checkedAt: row.checkedAt.toISOString(), credentialId: row.credentialId }));
    return { lastRunAt: run?.checkedAt.toISOString() ?? null, accounts };
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.seedFromEnv(process.env['GATEWAY_URL'], process.env['GATEWAY_API_KEY']);
  }

  async seedFromEnv(url: string | undefined, apiKey: string | undefined): Promise<boolean> {
    const baseUrl = (url ?? '').trim().replace(/\/+$/, '');
    if (!baseUrl || !apiKey) return false;
    const rows = await this.credentials.list('api-wrapper');
    if (rows.some((row) => (row.metadata['baseUrl'] ?? '').replace(/\/+$/, '') === baseUrl)) return false;
    await this.credentials.create({
      type: 'api-wrapper',
      name: 'Lab gateway (this server)',
      description: 'The gateway container beside this API, seeded from GATEWAY_URL.',
      values: { baseUrl, apiKey },
      poolSlots: 1,
    });
    this.log.log(`Seeded the api-wrapper credential for ${baseUrl}`);
    return true;
  }

  async gatewayOf(credentialId: string): Promise<{ id: string; baseUrl: string; apiKey: string }> {
    // A client that asked before it knew which gateway it meant sends the
    // words "null" or "undefined" — a 400 that says so, not a vault miss.
    if (!credentialId || credentialId === 'null' || credentialId === 'undefined') {
      throw new BadRequestException('No gateway credential was named — pick the gateway first.');
    }
    const values = await this.credentials.resolve(credentialId, 'api-wrapper');
    return { id: credentialId, baseUrl: (values['baseUrl'] ?? '').replace(/\/+$/, ''), apiKey: values['apiKey'] ?? '' };
  }

  /** The seeded gateway, else the first api-wrapper credential. */
  async defaultCredentialId(): Promise<string | null> {
    const rows = await this.credentials.list('api-wrapper');
    const seeded = process.env['GATEWAY_URL']?.trim().replace(/\/+$/, '');
    const preferred = seeded ? rows.find((row) => (row.metadata['baseUrl'] ?? '').replace(/\/+$/, '') === seeded) : undefined;
    return (preferred ?? rows[0])?.id ?? null;
  }

  // ── forwarding ──────────────────────────────────────────────────────────

  private async call<T>(
    credentialId: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    options: { body?: unknown; timeoutMs?: number } = {},
  ): Promise<T> {
    const gateway = await this.gatewayOf(credentialId);
    let response: Response;
    try {
      response = await fetch(`${gateway.baseUrl}${path}`, {
        method,
        headers: {
          'x-api-key': gateway.apiKey,
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
      });
    } catch (cause) {
      throw new BadGatewayException(`The gateway did not answer: ${(cause as Error).message}`);
    }
    return this.answer<T>(response);
  }

  private async answer<T>(response: Response): Promise<T> {
    const text = await response.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      /* the gateway (or a proxy in front of it) answered with something else */
    }
    if (!response.ok) {
      const detail =
        typeof body === 'object' && body !== null && 'detail' in body
          ? String((body as { detail: unknown }).detail)
          : text.slice(0, 300) || response.statusText;
      throw new HttpException(`Gateway: ${detail}`, response.status >= 500 ? 502 : response.status);
    }
    return body as T;
  }

  /**
   * Every channel and Page the gateway's signed-in profiles can post to, and
   * which of them the lab already has a channel credential for. Each listing
   * runs the profile's browser, so they go one after another and an account
   * that cannot be listed is reported beside the rest rather than failing it.
   */
  async channels(credentialId: string): Promise<GatewayChannels> {
    const known = await this.prisma.client.credential.findMany({
      where: { type: { in: ['youtube-studio', 'facebook-studio'] } },
      select: { id: true, type: true, metadata: true },
    });
    const existing = (platform: 'YOUTUBE' | 'FACEBOOK', account: string, id: string) =>
      known.find((row) => {
        const meta = (row.metadata ?? {}) as Record<string, string>;
        return (
          row.type === (platform === 'YOUTUBE' ? 'youtube-studio' : 'facebook-studio') &&
          meta['gatewayAccount'] === account &&
          (platform === 'YOUTUBE' ? meta['channelId'] : meta['pageId']) === id
        );
      })?.id ?? null;
    const channels: GatewayChannel[] = [];
    const problems: GatewayChannels['problems'] = [];
    for (const [platform, wrapper] of [['YOUTUBE', 'youtube'], ['FACEBOOK', 'facebook']] as const) {
      let accounts: { id: string }[];
      try {
        accounts = (await this.call<{ accounts: { id: string }[] }>(credentialId, 'GET', `/${wrapper}/v1/accounts`, { timeoutMs: 30_000 })).accounts;
      } catch (cause) {
        problems.push({ platform, account: '*', detail: (cause as Error).message });
        continue;
      }
      for (const account of accounts) {
        try {
          if (platform === 'YOUTUBE') {
            const listed = await this.call<{ channels: { channel_id: string | null; title: string | null; handle?: string | null; avatar_url?: string | null; byline?: string | null }[] }>(
              credentialId, 'GET', `/youtube/v1/channels?account=${encodeURIComponent(account.id)}`, { timeoutMs: 300_000 },
            );
            for (const channel of listed.channels) {
              if (!channel.channel_id) continue;
              channels.push({ platform, account: account.id, id: channel.channel_id, name: channel.title, handle: channel.handle ?? null, avatarUrl: channel.avatar_url ?? null, credentialId: existing(platform, account.id, channel.channel_id) });
              const followers = subscribersOf(channel.byline);
              const known = existing(platform, account.id, channel.channel_id);
              if (known && followers !== null) await this.credentials.annotate(known, { metadata: { accountFollowers: String(followers) } }).catch(() => undefined);
            }
          } else {
            const listed = await this.call<{ pages: { page_id: string; name: string | null; avatar_url?: string | null }[] }>(
              credentialId, 'GET', `/facebook/v1/pages?account=${encodeURIComponent(account.id)}`, { timeoutMs: 300_000 },
            );
            for (const page of listed.pages) {
              channels.push({ platform, account: account.id, id: page.page_id, name: page.name, avatarUrl: page.avatar_url ?? null, credentialId: existing(platform, account.id, page.page_id) });
            }
          }
        } catch (cause) {
          problems.push({ platform, account: account.id, detail: (cause as Error).message });
        }
      }
    }
    // Discovery is the one read that sees each channel's current face, so it
    // refreshes the identity of every channel the lab already holds — a new
    // picture or handle reaches Performance the next time anyone lists them.
    for (const channel of channels) {
      if (channel.credentialId) await this.rememberIdentity(channel.credentialId, channel).catch(() => undefined);
    }
    return { channels, problems };
  }

  /**
   * A gateway channel's name, handle and picture, under the same identity keys
   * an OAuth-connected account's Test writes (`accountName`, `accountHandle`,
   * `accountAvatarUrl`), so every reader of a channel's identity — Performance,
   * Nova's account labels, post attribution — treats both kinds alike.
   */
  private async rememberIdentity(credentialId: string, channel: { name?: string | null; handle?: string | null; avatarUrl?: string | null }): Promise<void> {
    const metadata: Record<string, string> = {};
    if (channel.name) metadata['accountName'] = channel.name;
    if (channel.handle) metadata['accountHandle'] = channel.handle;
    if (channel.avatarUrl) metadata['accountAvatarUrl'] = channel.avatarUrl;
    if (Object.keys(metadata).length > 0) await this.credentials.annotate(credentialId, { metadata });
  }

  /** A channel credential for each picked channel; one already connected is left as it is. */
  async addChannels(input: AddGatewayChannels, userId?: string): Promise<{ created: string[]; skipped: string[] }> {
    const created: string[] = [];
    const skipped: string[] = [];
    for (const channel of input.channels) {
      const type = channel.platform === 'YOUTUBE' ? 'youtube-studio' : 'facebook-studio';
      const idField = channel.platform === 'YOUTUBE' ? 'channelId' : 'pageId';
      const duplicate = await this.prisma.client.credential.findFirst({
        where: { type, AND: [{ metadata: { path: ['gatewayAccount'], equals: channel.account } }, { metadata: { path: [idField], equals: channel.id } }] },
        select: { id: true },
      });
      if (duplicate) {
        skipped.push(duplicate.id);
        await this.rememberIdentity(duplicate.id, channel).catch(() => undefined);
        continue;
      }
      const name = (channel.name ?? channel.id).slice(0, 60);
      const row = await this.credentials.create(
        {
          name: `${channel.platform === 'YOUTUBE' ? 'YouTube' : 'Facebook'} · ${name}`,
          type,
          ...(input.category ? { category: input.category } : {}),
          values:
            channel.platform === 'YOUTUBE'
              ? { gatewayAccount: channel.account, channelId: channel.id, channelTitle: channel.name ?? '' }
              : { gatewayAccount: channel.account, pageId: channel.id, pageName: channel.name ?? '' },
        },
        userId,
      );
      await this.rememberIdentity(row.id, channel).catch(() => undefined);
      created.push(row.id);
    }
    return { created, skipped };
  }

  /**
   * Creates a brand-new channel/Page inside an already-connected gateway
   * account, and — only once the gateway actually succeeds — makes a
   * channel credential for it the same way `addChannels` does for a
   * discovered one. The gateway's routes for this answer 501
   * ("not_implemented") until a live discovery pass against Studio's
   * "Create channel" / Business Suite's "Create Page" flow exists
   * (`gateway/src/wrappers/{youtube,facebook}/client.py`,
   * `NotBuiltYetError`) — `this.call` surfaces that as an `HttpException`
   * with the gateway's own status, so the operator sees exactly that it is
   * not built yet, not a generic failure.
   */
  async createChannel(credentialId: string, input: CreateGatewayChannel, userId?: string): Promise<CredentialDto> {
    const path = input.platform === 'YOUTUBE' ? '/youtube/v1/channels/create' : '/facebook/v1/pages/create';
    const body =
      input.platform === 'YOUTUBE'
        ? { account: input.account, name: input.name }
        : { account: input.account, name: input.name, category: input.category ?? null };
    const created = await this.call<{ account: string; channel_id?: string; page_id?: string; title?: string; name?: string; handle?: string }>(
      credentialId,
      'POST',
      path,
      { body, timeoutMs: 300_000 },
    );
    const id = input.platform === 'YOUTUBE' ? created.channel_id : created.page_id;
    if (!id) throw new BadGatewayException('The gateway reported success but named no channel/Page id.');
    const { created: rows, skipped } = await this.addChannels(
      {
        channels: [{ platform: input.platform, account: input.account, id, name: created.title ?? created.name ?? input.name, handle: created.handle ?? null }],
      },
      userId,
    );
    // A channel the lab already held comes back as skipped, not created.
    return this.credentials.get((rows[0] ?? skipped[0])!);
  }

  /**
   * Flow's accounts as its video budget sees them — ready, resting, flagged
   * (and until when), clips today (docs/flow-accounts.md). A cheap read: no
   * browser, no credits scrape.
   */
  flowLimits(credentialId: string): Promise<FlowLimits> {
    return this.call<FlowLimits>(credentialId, 'GET', '/flow/v1/limits', { timeoutMs: 30_000 });
  }

  /**
   * Try one account now — the nightly check's probe, on demand, for the
   * minute after a sign-in (docs/flow-accounts.md). Read-only on the gateway's
   * side: it never renews a session. Recorded as an `AccountCheck` row like
   * the nightly pass's, so the phone (which reads checks) and the dashboard
   * (which reads the roster's verdict) turn green together.
   */
  async checkAccount(credentialId: string, provider: GatewayProvider, account: string): Promise<GatewayAccountCheck> {
    const key = `${credentialId}/${provider}/${account}`;
    if (this.checking.has(key)) throw new ConflictException('This account is being checked already.');
    this.checking.add(key);
    try {
      let answer: { verdict?: string; detail?: string | null; email?: string | null };
      try {
        // The gateway answers within 75 s whatever the browser does.
        answer = await this.call(credentialId, 'POST', '/admin/sessions/probe', { body: { provider, account }, timeoutMs: 100_000 });
      } catch (error) {
        // The gateway knows the profile but this provider has not loaded it:
        // a sign-in just added it, and the restart that loads it is under way.
        if (error instanceof HttpException && error.getStatus() === 404) {
          throw new NotFoundException('The gateway has not loaded this account yet — it restarts to load a new sign-in. Check again in a minute.');
        }
        throw error;
      }
      const checkedAt = new Date();
      const verdict = answer.verdict ?? 'error';
      const detail = answer.detail ?? null;
      await this.prisma.client.accountCheck
        .create({
          data: {
            runId: `manual-${checkedAt.toISOString()}`,
            credentialId,
            provider,
            account,
            email: answer.email ?? null,
            state: verdict,
            detail: detail?.slice(0, 1000) ?? null,
            checkedAt,
          },
        })
        .catch((error: unknown) => this.log.warn(`Could not record the check of ${provider}/${account}: ${String(error)}`));
      // A person pressed Check now: a fresh count, whatever the automatic checks had reached.
      const state = await this.recordRecovery(credentialId, provider, account, verdict, detail, checkedAt).catch((error: unknown) => {
        this.log.warn(`Could not record the recovery state of ${provider}/${account}: ${String(error)}`);
        return null;
      });
      this.changed(credentialId, provider, account, state);
      return { provider, account, verdict, detail, checkedAt: checkedAt.toISOString() };
    } finally {
      this.checking.delete(key);
    }
  }

  /**
   * Whether the Restart button can do anything for this gateway. Only the
   * container beside the API — the seeded `GATEWAY_URL` row — is reachable by
   * the housekeeper; a desktop gateway behind a tunnel is restarted on that
   * desktop.
   */
  async restartable(credentialId: string): Promise<GatewayRestartable> {
    const gateway = await this.gatewayOf(credentialId);
    const seeded = (process.env['GATEWAY_URL'] ?? '').trim().replace(/\/+$/, '');
    if (!seeded || gateway.baseUrl !== seeded) {
      return { restartable: false, reason: 'This gateway runs on another machine — restart it there (pnpm gateway:up, or ./serve.sh restart).' };
    }
    if (!this.docker.configured) {
      return { restartable: false, reason: 'No housekeeper is configured, so the lab cannot restart containers here.' };
    }
    return { restartable: true, reason: null };
  }

  async restart(credentialId: string): Promise<{ restarted: string; at: string }> {
    const can = await this.restartable(credentialId);
    if (!can.restartable) throw new ConflictException(can.reason);
    return this.docker.restartGateway();
  }

  /** Forget that an account cannot make `kind` — the operator verified it, or made it eligible. */
  async capable(credentialId: string, accountId: string, provider: string, kind: string): Promise<{ cleared: boolean }> {
    const query = new URLSearchParams({ provider, kind });
    const result = await this.call<{ cleared: boolean }>(credentialId, 'POST', `/admin/sessions/accounts/${encodeURIComponent(accountId)}/capable?${query}`);
    this.changed(credentialId, provider, accountId);
    return result;
  }

  /**
   * Put an account a provider flagged back in rotation before its bench ends,
   * and record it as a check — so the phone's row, the Overview's count and
   * the live watch all see the recovery, not a flag that lingers.
   */
  async unflag(credentialId: string, accountId: string): Promise<{ account: string; cleared: string[] }> {
    const result = await this.call<{ account: string; cleared: string[] }>(credentialId, 'POST', `/admin/sessions/accounts/${encodeURIComponent(accountId)}/unflag`);
    const checkedAt = new Date();
    await this.prisma.client.accountCheck
      .createMany({
        data: (result.cleared?.length ? result.cleared : ['flow']).map((provider) => ({
          runId: `unflag-${checkedAt.toISOString()}`,
          credentialId,
          provider,
          account: accountId,
          state: 'ok',
          detail: 'Flag cleared by the operator.',
          checkedAt,
        })),
      })
      .catch((error: unknown) => this.log.warn(`Could not record the unflag of ${accountId}: ${String(error)}`));
    this.changed(credentialId, 'flow', accountId);
    return result;
  }

  /**
   * Every gateway account's standing, computed once (`accountStatusRows`,
   * `shared`) — the Overview, Settings → Gateway and the phone all read this,
   * so they cannot disagree about who is signed out or flagged. Shared for ten
   * seconds; anything that changes an account clears it.
   */
  accountStatus(fresh = false): Promise<AccountStatus> {
    const now = Date.now();
    if (!fresh && this.statusCache && now - this.statusCache.at < 10_000) return this.statusCache.value;
    const value = this.readAccountStatus().catch((error: unknown) => {
      this.statusCache = null;
      throw error;
    });
    this.statusCache = { at: now, value };
    return value;
  }

  private async readAccountStatus(): Promise<AccountStatus> {
    const credentials = await this.credentials.list('api-wrapper');
    const { accounts: checks } = await this.accountChecks();
    const recovery = { settings: await this.recoverySettings(), records: await this.recoveryRecords() };
    const rows: AccountStatusRow[] = [];
    const unreachable: string[] = [];
    for (const credential of credentials) {
      const [roster, limits] = await Promise.all([
        this.call<GatewayRoster>(credential.id, 'GET', '/admin/sessions/accounts', { timeoutMs: 30_000 }).catch(() => null),
        this.flowLimits(credential.id).catch(() => null),
      ]);
      if (!roster) {
        unreachable.push(credential.id);
        continue;
      }
      rows.push(...accountStatusRows(credential.id, roster, limits?.accounts, checks.filter((check) => check.credentialId === credential.id), Date.now(), recovery));
    }
    return accountStatusOf(rows, unreachable);
  }

  /** Something changed an account — the next status read goes to the gateway. */
  forgetStatus(): void {
    this.statusCache = null;
  }

  /**
   * Start actually trying every account. The roster is a cached read — the
   * gateway computes it "without doing any work" — so this is the only thing
   * that can answer "which account is not signed in".
   *
   * Answers at once with a pass to poll: a browser account costs a page load,
   * so a full pass is minutes, and a response idle for 100 s behind Cloudflare
   * is a 524.
   */
  startVerify(credentialId: string): Promise<VerifyPass> {
    return this.call<VerifyPass>(credentialId, 'POST', '/admin/sessions/verify');
  }

  readVerify(credentialId: string, passId: string): Promise<VerifyPass> {
    return this.call<VerifyPass>(credentialId, 'GET', `/admin/sessions/verify/${encodeURIComponent(passId)}`);
  }

  stopVerify(credentialId: string, passId: string): Promise<VerifyPass> {
    return this.call<VerifyPass>(credentialId, 'DELETE', `/admin/sessions/verify/${encodeURIComponent(passId)}`);
  }

  /**
   * Delete an imported profile — its cookies, its identity, the directory.
   *
   * Irreversible, and the bytes are the point: a profile is a live Google
   * session, so an unwanted one left on disk leaves an account signed in on
   * the server. The dashboard confirms before calling this.
   */
  async forgetAccount(credentialId: string, accountId: string): Promise<{ id: string; deleted: boolean; restart_required: boolean }> {
    const result = await this.call<{ id: string; deleted: boolean; restart_required: boolean }>(credentialId, 'DELETE', `/admin/sessions/accounts/${encodeURIComponent(accountId)}`);
    await this.prisma.client.accountRecovery.deleteMany({ where: { credentialId, account: accountId } }).catch(() => undefined);
    this.changed(credentialId, 'all', accountId);
    return result;
  }

  /**
   * Sign one account out of one provider, keeping the profile for the rest —
   * where *Remove* (`forgetAccount`) takes the whole profile. Flow and Gemini
   * are one Google login, so either signs out both; the gateway restarts once
   * nothing is rendering.
   */
  async signOut(credentialId: string, accountId: string, provider: GatewayProvider): Promise<{ id: string; signed_out: string[]; cookies_removed: number; restart_required: boolean }> {
    const result = await this.call<{ id: string; signed_out: string[]; cookies_removed: number; restart_required: boolean }>(
      credentialId,
      'POST',
      `/admin/sessions/accounts/${encodeURIComponent(accountId)}/sign-out`,
      { body: { provider } },
    );
    this.changed(credentialId, provider, accountId);
    return result;
  }

  /**
   * One account's own Auto switch for the automatic checks: on, off, or null
   * to follow its provider's switch in the `recovery` setting.
   */
  async setAccountAuto(credentialId: string, accountId: string, provider: GatewayProvider, auto: boolean | null): Promise<{ provider: string; account: string; auto: boolean | null }> {
    await this.prisma.client.accountRecovery.upsert({
      where: { credentialId_provider_account: { credentialId, provider, account: accountId } },
      // Turned back on after a hand-over: start a fresh count.
      create: { credentialId, provider, account: accountId, auto },
      update: auto === false ? { auto } : { auto, state: 'idle', attempts: 0, nextAttemptAt: null },
    });
    this.changed(credentialId, provider, accountId);
    return { provider, account: accountId, auto };
  }

  /** What a Check now found, as the account's automatic-check state. */
  private async recordRecovery(credentialId: string, provider: string, account: string, verdict: string, detail: string | null, at: Date): Promise<RecoveryState> {
    const settings = await this.recoverySettings();
    const next = afterOutcome({ attempts: 0 }, outcomeOfVerdict(verdict, detail), settings, at.getTime());
    const data = {
      state: next.state,
      attempts: next.attempts,
      nextAttemptAt: next.nextAttemptAt ? new Date(next.nextAttemptAt) : null,
      lastAttemptAt: at,
      lastStep: 'manual',
      lastDetail: next.lastDetail?.slice(0, 1000) ?? null,
      ...(next.recoveredAt ? { recoveredAt: new Date(next.recoveredAt) } : {}),
    };
    await this.prisma.client.accountRecovery.upsert({
      where: { credentialId_provider_account: { credentialId, provider, account } },
      create: { credentialId, provider, account, ...data },
      update: data,
    });
    return next.state;
  }

  private async recoverySettings() {
    const rows = await this.prisma.client.labSetting.findMany({ where: { key: 'recovery' } }).catch(() => []);
    return resolveLabSettings(rows).recovery;
  }

  private async recoveryRecords(): Promise<RecoveryRecordLike[]> {
    const rows = await this.prisma.client.accountRecovery.findMany().catch(() => []);
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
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
  }

  accounts(credentialId: string): Promise<GatewayRoster> {
    // Starts every wrapper's pool the first time, which reads cookie jars.
    return this.call<GatewayRoster>(credentialId, 'GET', '/admin/sessions/accounts', { timeoutMs: 120_000 });
  }

  /**
   * The profiles whose jar holds a Google session, for a consent page to
   * open in. Read from the roster the dashboard already lists, so there is
   * no second notion of what a profile is.
   */
  async googleProfiles(credentialId: string): Promise<{ id: string; email: string | null }[]> {
    const roster = await this.accounts(credentialId);
    const google = new Set(['flow', 'gemini']);
    return (roster.imported ?? [])
      .filter((profile) => (profile.providers ?? []).some((slug) => google.has(slug)))
      .map((profile) => ({ id: profile.id, email: profile.email ?? null }));
  }

  async openSession(credentialId: string, input: OpenGatewaySessionInput): Promise<GatewaySession> {
    const opened = await this.call<GatewaySession & { token: string }>(credentialId, 'POST', '/admin/sessions', {
      body: input,
      timeoutMs: 90_000,
    });
    const { token, ...session } = opened;
    this.sessionTokens.set(session.id, { credentialId, token });
    return session;
  }

  /**
   * Capture one TikTok Ads inspiration template by its grid position
   * (`TikTokAdsClient.capture_inspiration`'s own docstring explains why
   * position rather than identity — the "Browse Inspiration" noVNC session
   * and this call drive two separate browser processes with no shared
   * handle, so the operator reads a card's position off the live view and
   * passes it here rather than the lab reading "whatever is on screen").
   *
   * Every capture is appended to `node_memory` under `tiktok-ads:inspiration`
   * (ADR 0029's append-only rule), and a real example clip is kept as an
   * ordinary `UPLOAD` artifact (`metadata.kept = true`) so it shows up on
   * the Files page as a reference, not generated output.
   */
  async captureInspiration(
    credentialId: string,
    index: number,
  ): Promise<{ category: string | null; note: string | null; artifactId: string | null }> {
    const result = await this.call<{
      category: string | null;
      note: string | null;
      clip: { url: string; revised_prompt: string | null } | null;
    }>(credentialId, 'POST', '/tiktok-ads/v1/inspiration/capture', { body: { index }, timeoutMs: 120_000 });

    await this.prisma.client.nodeMemory.create({
      data: {
        scope: 'tiktok-ads:inspiration',
        value: { category: result.category, note: result.note, index, capturedAt: new Date().toISOString() },
      },
    });

    let artifactId: string | null = null;
    if (result.clip) {
      const gateway = await this.gatewayOf(credentialId);
      const response = await fetch(`${gateway.baseUrl}/tiktok-ads${result.clip.url}`, {
        headers: { 'x-api-key': gateway.apiKey },
      });
      if (response.ok && response.body) {
        const artifact = await this.artifacts.upload(
          {
            filename: `tiktok-ads-inspiration-${Date.now()}.mp4`,
            mimeType: 'video/mp4',
            kind: 'VIDEO',
            stream: Readable.fromWeb(response.body as never),
          },
          'tiktok-ads-inspiration',
          200 * 1024 * 1024,
          { kept: true, reference: true, source: 'tiktok-ads-inspiration', category: result.category, note: result.note },
        );
        artifactId = artifact.id;
      }
    }
    return { category: result.category, note: result.note, artifactId };
  }

  /**
   * A browser opened on a consent page, with the OAuth redirect caught beside it.
   *
   * Google's Antigravity client fixes its redirect at
   * `http://localhost:51121/oauth-callback`, so on a deployed lab it reaches
   * no machine but the gateway's own — which is why this exists at all. The
   * browser is the stock Firefox a `source` target uses: Google answers
   * Playwright's build with "this browser or app may not be secure" every
   * time, and goes straight through on the ESR beside it.
   */
  async openOAuthSession(
    credentialId: string,
    input: { url: string; account?: string | undefined },
  ): Promise<GatewaySession> {
    const opened = await this.call<GatewaySession & { token: string }>(credentialId, 'POST', '/admin/sessions/oauth', {
      body: { url: input.url, ...(input.account ? { account: input.account } : {}) },
      timeoutMs: 90_000,
    });
    const { token, ...session } = opened;
    this.sessionTokens.set(session.id, { credentialId, token });
    return session;
  }

  async currentSession(credentialId: string): Promise<GatewaySession | null> {
    const body = await this.call<{ session: (GatewaySession & { token: string }) | null }>(
      credentialId,
      'GET',
      '/admin/sessions/current',
    );
    if (!body.session) return null;
    const { token, ...session } = body.session;
    this.sessionTokens.set(session.id, { credentialId, token });
    return session;
  }

  /**
   * Names an account. The id is the profile directory and never changes —
   * renaming it would break every pool state — so this is a display name
   * stored beside the detected address.
   */
  renameAccount(credentialId: string, accountId: string, label: string): Promise<{ id: string; label: string | null }> {
    return this.call<{ id: string; label: string | null }>(
      credentialId,
      'PATCH',
      `/admin/sessions/accounts/${encodeURIComponent(accountId)}`,
      { body: { label } },
    );
  }

  extendSession(credentialId: string, sessionId: string): Promise<GatewaySession> {
    return this.call<GatewaySession>(credentialId, 'POST', `/admin/sessions/${encodeURIComponent(sessionId)}/extend`);
  }

  async finishSession(credentialId: string, sessionId: string): Promise<GatewaySessionVerdict> {
    const verdict = await this.call<GatewaySessionVerdict>(
      credentialId,
      'POST',
      `/admin/sessions/${encodeURIComponent(sessionId)}/finish`,
      { timeoutMs: 90_000 },
    );
    this.sessionTokens.delete(sessionId);
    await this.recordSignIn(credentialId, verdict);
    this.statusCache = null;
    void this.verifyAfterFinish(credentialId, verdict);
    return verdict;
  }

  /**
   * The real check, in the background, for the account a person just looked
   * at — whatever Finish or Next said. Walking every account and pressing
   * Next, the operator signs in only where needed; this is what makes the
   * row say what is really true afterwards (operator, 2026-10-18: "verify by
   * loading the real browser so it can track that"). A Google login is
   * checked once, through Gemini: Google's own answer first, then a real
   * session; the family shares it. Recorded like Check now.
   */
  private async verifyAfterFinish(credentialId: string, verdict: GatewaySessionVerdict): Promise<void> {
    if (verdict.provider === 'oauth' || !verdict.account) return;
    const provider = GOOGLE_FAMILY.has(verdict.provider) ? 'gemini' : verdict.provider;
    try {
      const result = await this.checkAccount(credentialId, provider as GatewayProvider, verdict.account);
      this.log.log(`Checked ${provider}/${verdict.account} after the sign-in window: ${result.verdict}`);
    } catch (error) {
      this.log.warn(`Could not check ${provider}/${verdict.account} after the sign-in window: ${String(error)}`);
    }
  }

  /**
   * A sign-in that took is an answer about the account: recorded like a
   * check, so the phone's row turns green the moment Finish returns rather
   * than at the next check. One row per provider the sign-in proves
   * (`signedInProviders`) — not every provider the jar serves.
   */
  private async recordSignIn(credentialId: string, verdict: GatewaySessionVerdict): Promise<void> {
    if (verdict.signed_in !== true || verdict.provider === 'oauth' || !verdict.account) return;
    const providers = signedInProviders(verdict.provider, verdict.providers ?? []);
    if (providers.length === 0) return;
    const checkedAt = new Date();
    const email = verdict.google_accounts?.length === 1 ? verdict.google_accounts[0]! : null;
    await this.prisma.client.accountCheck
      .createMany({
        data: providers.map((provider) => ({
          runId: `finish-${checkedAt.toISOString()}`,
          credentialId,
          provider,
          account: verdict.account,
          email: provider === 'flow' || provider === 'gemini' ? email : null,
          state: 'signed_in',
          detail: 'Signed in from the gateway browser.',
          checkedAt,
        })),
      })
      .catch((error: unknown) => this.log.warn(`Could not record the sign-in of ${verdict.account}: ${String(error)}`));
    // A person signed it in: the automatic checks start a fresh count for it.
    await this.prisma.client.accountRecovery
      .updateMany({
        where: { credentialId, account: verdict.account, provider: { in: providers }, state: { not: 'idle' } },
        data: { state: 'recovered', attempts: 0, nextAttemptAt: null, recoveredAt: checkedAt, lastDetail: 'Signed in by a person' },
      })
      .catch(() => undefined);
    for (const provider of providers) this.changed(credentialId, provider, verdict.account, 'recovered');
  }

  /**
   * What the VNC bridge needs to dial the gateway for one session. The token
   * is recovered from the gateway after an API restart, so a session that
   * outlives a deploy is still reachable.
   */
  async vncTarget(credentialId: string, sessionId: string): Promise<{ url: string; apiKey: string } | null> {
    let held = this.sessionTokens.get(sessionId);
    if (!held || held.credentialId !== credentialId) {
      await this.currentSession(credentialId).catch(() => null);
      held = this.sessionTokens.get(sessionId);
    }
    if (!held || held.credentialId !== credentialId) return null;
    const gateway = await this.gatewayOf(credentialId);
    const url = new URL(`${gateway.baseUrl}/admin/sessions/${encodeURIComponent(sessionId)}/vnc`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('token', held.token);
    return { url: url.toString(), apiKey: gateway.apiKey };
  }

  // ── import ──────────────────────────────────────────────────────────────

  async mintImportToken(credentialId: string, userId: string): Promise<{ token: string; expiresAt: string; command: string }> {
    await this.gatewayOf(credentialId); // 404s if it is not an api-wrapper credential
    const token = randomBytes(32).toString('base64url');
    await this.queue.redis.set(importKey(token), JSON.stringify({ credentialId, userId }), 'PX', IMPORT_TOKEN_TTL_MS);
    const base = this.publicApiBase();
    return {
      token,
      expiresAt: new Date(Date.now() + IMPORT_TOKEN_TTL_MS).toISOString(),
      command: `python3 <(curl -fsSL ${base}/gateway/exporter.py) --to ${base}/gateway/import --token ${token}`,
    };
  }

  /** Redeems a token exactly once; null when it is unknown or already used. */
  async consumeImportToken(token: string): Promise<{ credentialId: string; userId: string } | null> {
    if (!token || token.length > 128) return null;
    const raw = await this.queue.redis.getdel(importKey(token));
    return raw ? (JSON.parse(raw) as { credentialId: string; userId: string }) : null;
  }

  /** Streams an uploaded bundle through to the gateway without buffering it here. */
  async forwardImport(credentialId: string, body: Readable, replaceAll: boolean): Promise<GatewayImportResult> {
    const gateway = await this.gatewayOf(credentialId);
    const url = new URL(`${gateway.baseUrl}/admin/sessions/import`);
    if (replaceAll) url.searchParams.set('replace_all', 'true');
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'x-api-key': gateway.apiKey, 'content-type': 'application/gzip' },
        // A web stream, so undici streams the bundle through instead of
        // buffering 64 MB in this process; `duplex` is what Node's fetch
        // requires to send a streaming body at all.
        body: Readable.toWeb(body) as unknown as RequestInit['body'],
        duplex: 'half',
        signal: AbortSignal.timeout(180_000),
      } as RequestInit);
    } catch (cause) {
      throw new BadGatewayException(`The gateway did not take the bundle: ${(cause as Error).message}`);
    }
    return this.answer<GatewayImportResult>(response);
  }

  private publicApiBase(): string {
    const base = (this.config.API_PUBLIC_URL ?? this.config.BETTER_AUTH_URL ?? '').replace(/\/+$/, '');
    if (!base) throw new NotFoundException('API_PUBLIC_URL is not set; the import command needs the lab’s address.');
    return base;
  }
}

/** Fifteen minutes: enough to switch to the desktop and paste one line. */
const IMPORT_TOKEN_TTL_MS = 15 * 60_000;

function importKey(token: string): string {
  // Hashed, so a Redis key dump does not hand out live tokens.
  return `homelab:gateway:import:${createHash('sha256').update(token).digest('hex')}`;
}


/**
 * YouTube's channel switcher byline — "No subscribers", "12 subscribers",
 * "1.2K subscribers" — as a count, or null when it says something else.
 */
export function subscribersOf(byline: string | null | undefined): number | null {
  if (!byline) return null;
  if (/^no subscribers/i.test(byline.trim())) return 0;
  const match = /([\d.,]+)\s*([KMB]?)\s+subscribers?/i.exec(byline);
  if (!match) return null;
  const number = Number(match[1]!.replace(/,/g, ''));
  const scale = { '': 1, K: 1e3, M: 1e6, B: 1e9 }[match[2]!.toUpperCase() as '' | 'K' | 'M' | 'B'];
  return Number.isFinite(number) ? Math.round(number * scale) : null;
}
