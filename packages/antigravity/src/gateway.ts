import { randomUUID } from 'node:crypto';
import {
  AgyRequestSessionStore,
  ANTIGRAVITY_ENDPOINT_FALLBACKS,
  applyClaudeTransforms,
  buildAgyAgentRequestMetadata,
  buildAntigravityHarnessUserAgent,
  ensureProjectContext,
  fetchQuotaSummary,
  fetchWithAgyCliTransport,
  formatRefreshParts,
  getModelFamily,
  normalizeGeminiTools,
  orderAgyRequestPayloadInPlace,
  parseRefreshParts,
  refreshAntigravityToken,
  resolveModelForHeaderStyle,
  sanitizeCrossModelPayloadInPlace,
  toGeminiSchema,
  type OAuthAuthDetails,
} from '@cortexkit/antigravity-auth-core';
import { cooldownMsFrom, isUsable, selectAccount, type AccountStore, type AntigravityAccount } from './accounts.js';
import { toGeminiRequest } from './codec.js';
import { canonicalModel } from './models.js';
import {
  AccountAccessError,
  AccountAuthenticationError,
  AccountCooldownError,
  AccountRequestTimeoutError,
  UpstreamUnavailableError,
} from './errors.js';
import { reasoningVariant } from './reasoning.js';
import type { ChatCompletionRequest, GeminiPayload } from './types.js';

/**
 * The Antigravity transport.
 *
 * **Why this one provider is in-process** while Flow, Gemini-web and Qwen stay
 * behind the separate gateway: those have no API at all, so
 * reaching them means driving a signed-in browser, and a browser session is
 * the thing that cannot be moved. Antigravity is plain HTTPS against fixed
 * Google hosts with an OAuth token — there is no session to host, so there is
 * nothing for a second server to own (docs/adr/0032).
 *
 * **It does not use `ctx.http`, and it is the only thing in the lab that may
 * not.** `fetchWithAgyCliTransport` builds its own request: a specific header
 * order, a response-header timeout separate from a body idle timeout, and a
 * content-length-bounded stream. Rebuilding that on top of the guarded client
 * would mean reimplementing the part of this integration most likely to be the
 * reason it works. What makes the exception safe is that the destinations are
 * three compile-time constants in `auth-core` — there is no caller-supplied
 * URL for an SSRF guard to have an opinion about — and that no tool can reach
 * this class except through a node whose inputs are a prompt and a model
 * (docs/http-safety.md).
 */

interface AccessEntry {
  access: string;
  expires: number;
  refresh: string;
}

/** Every side effect, injectable, so the ported tests need no network. */
export interface GatewayDependencies {
  refresh(refreshToken: string): Promise<{ access: string; refresh: string; expires: number }>;
  project(auth: OAuthAuthDetails): ReturnType<typeof ensureProjectContext>;
  send(
    url: string,
    init: RequestInit,
    options: { signal?: AbortSignal | null; idleTimeoutMs: number },
  ): Promise<Response>;
  now(): number;
  quota?: typeof fetchQuotaSummary;
}

export const defaultGatewayDependencies: GatewayDependencies = {
  refresh: refreshAntigravityToken,
  project: ensureProjectContext,
  send: fetchWithAgyCliTransport,
  now: Date.now,
};

export interface GatewayOptions {
  /** Floor between two generation starts on one account. */
  minIntervalMs?: number;
  /** How long one generation may take before its account is released. */
  requestTimeoutMs?: number;
  /** How long a successful quota read vouches for an account. */
  availabilityTtlMs?: number;
}

export interface GatewayResult {
  /** The raw SSE body. Reading it to the end is what releases the account. */
  response: Response;
  requestedModel: string;
  effectiveModel: string;
  accountId: string;
}

export interface AccountReadiness {
  id: string;
  email: string | null;
  ready: boolean;
  cooldownUntil: number | null;
  quota?: Record<string, unknown>;
  error?: string;
}

/**
 * The statuses `auth-core` reported, read out of the one thing it gives us.
 *
 * `fetchQuotaSummary` throws a plain `Error` whose message is a `'; '`-joined
 * list of its own attempts — it exposes no typed error and no status property,
 * so the message is the only signal there is. The pattern is anchored to that
 * format rather than looking for a bare `403` anywhere in the string, which is
 * what the standalone server did: a response body or a project id
 * (`rising-fact-p403fc`) satisfies a loose match and would have an account
 * declared ineligible on the strength of a coincidence.
 *
 * A format change yields an empty list, so the caller reports "quota could not
 * be read" rather than inventing a verdict — the safe direction to fail.
 */
export function parseQuotaStatuses(message: string): number[] {
  return [...message.matchAll(/retrieveUserQuotaSummary (\d{3}) at /g)].map((match) =>
    Number(match[1]),
  );
}

/**
 * When this account can answer again, read off its quota buckets — or null
 * when nothing in them is spent, which makes a 429 a capacity hiccup.
 *
 * Buckets come in groups (Gemini; Claude and GPT), and a group answers only
 * while none of its live buckets is at zero, so a group reopens at the
 * *latest* reset among its spent buckets and the account at the *earliest*
 * group. Shape captured from `fetchQuotaSummary` on 2026-10-07: the Claude/GPT
 * group's weekly bucket at 0 with a `resetTime` three days out, its 5-hour
 * bucket `disabled` while the weekly one is spent.
 */
export function quotaRecoversAt(quota: Record<string, unknown>, now: number): number | null {
  const groups = ((quota['summary'] as { groups?: unknown } | undefined)?.groups ?? []) as {
    buckets?: { resetTime?: string; remainingFraction?: number; disabled?: boolean }[];
  }[];
  let earliest: number | null = null;
  for (const group of groups) {
    let reopens = now;
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled || (bucket.remainingFraction ?? 1) > 0) continue;
      const at = Date.parse(bucket.resetTime ?? '');
      if (Number.isFinite(at)) reopens = Math.max(reopens, at);
    }
    if (reopens <= now) return null;
    earliest = earliest === null ? reopens : Math.min(earliest, reopens);
  }
  return earliest;
}

export class AntigravityGateway {
  private readonly access = new Map<string, AccessEntry>();
  private readonly refreshes = new Map<string, Promise<OAuthAuthDetails>>();
  private readonly accountQueues = new Map<string, Promise<void>>();
  private readonly lastStarted = new Map<string, number>();
  private readonly availability = new Map<string, number>();
  private readonly sessions = new AgyRequestSessionStore('homelab-antigravity');

  constructor(
    private readonly accounts: AccountStore,
    private readonly dependencies: GatewayDependencies = defaultGatewayDependencies,
    private readonly options: GatewayOptions = {},
  ) {}

  private get requestTimeoutMs(): number {
    return this.options.requestTimeoutMs ?? 60_000;
  }

  /**
   * One generation, as an unread SSE stream.
   *
   * The account is held from here until the caller finishes the body — which
   * is why `releaseWithResponse` wraps it. Returning before the stream is
   * drained would let a second request start on an account Google is still
   * answering.
   */
  async chat(
    input: ChatCompletionRequest,
    accountId?: string | null,
    signal?: AbortSignal,
  ): Promise<GatewayResult> {
    const account = selectAccount(await this.accounts.list(), accountId);
    const release = await this.acquire(account);

    const timeoutController = new AbortController();
    const timeout = setTimeout(
      () =>
        timeoutController.abort(new DOMException('The model request timed out', 'TimeoutError')),
      this.requestTimeoutMs,
    );
    timeout.unref();
    const upstreamSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;
    const finish = (): void => {
      clearTimeout(timeout);
      release();
    };

    try {
      let auth = await this.authFor(account, false);
      let project = await this.dependencies.project(auth);
      await this.persistProject(account.id, project.auth.refresh);

      const resolved = this.resolveModel(input);
      const payload = toGeminiRequest(input);
      // A conversation passes its own id as `user`, so every turn of it shares
      // one Antigravity session; a one-shot node gets a fresh one.
      const scope = this.sessions.beginRequest(input.user?.trim() || randomUUID());
      const envelope = buildEnvelope(payload, resolved, project.effectiveProjectId, scope);

      let response = await this.sendWithFallback(envelope, auth, upstreamSignal);

      // One retry, on the same account. A 401 here is an access token that
      // expired between the check and the call, not a reason to try somebody
      // else's account.
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        auth = await this.authFor(account, true);
        project = await this.dependencies.project(auth);
        await this.persistProject(account.id, project.auth.refresh);
        response = await this.sendWithFallback(
          buildEnvelope(payload, resolved, project.effectiveProjectId, scope),
          auth,
          upstreamSignal,
        );
      }

      // Only when Google asked us to wait. A 429 carrying `Retry-After` is
      // the *account* being rate-limited; one without it is a *model* saying
      // it is out ("RESOURCE_EXHAUSTED"), and benching the account for a
      // made-up minute then blocks the models that would have answered —
      // measured on nova with a brand-new account at 100% quota, where
      // `gemini-flash` was exhausted and `claude-sonnet-4-6` was not. The
      // model ladder in `askAntigravity` handles that case; this would
      // defeat it.
      const retryAfter = response.headers.get('retry-after');
      if (response.status === 429 && retryAfter) {
        await this.recordCooldown(account.id, retryAfter);
      }

      return {
        response: this.releaseWithResponse(response, finish, upstreamSignal),
        requestedModel: input.model,
        effectiveModel: resolved.actualModel,
        accountId: account.id,
      };
    } catch (error) {
      finish();
      if (timeoutController.signal.aborted && !signal?.aborted) {
        throw new AccountRequestTimeoutError(account.id);
      }
      throw error;
    }
  }

  /**
   * The model to ask for, with the reasoning effort applied.
   *
   * The base resolution carries the model's *default* thinking settings, and
   * both are stripped before the chosen variant is applied — leaving them in
   * would have `medium` silently inherit a budget nobody picked.
   */
  private resolveModel(input: ChatCompletionRequest): ReturnType<typeof resolveModelForHeaderStyle> {
    // An alias is sent verbatim by the library, and Google stopped serving them.
    const model = canonicalModel(input.model);
    const base = resolveModelForHeaderStyle(model, 'antigravity');
    const variant = reasoningVariant(model, input.reasoning_effort);
    if (!variant) return base;

    const { thinkingBudget: _budget, thinkingLevel: _level, ...stripped } = base;
    if (variant.thinkingLevel) return { ...stripped, thinkingLevel: variant.thinkingLevel };
    if (variant.thinkingBudget !== undefined) {
      return { ...stripped, thinkingBudget: variant.thinkingBudget };
    }
    return base;
  }

  /** This account's quota, and the one place a 401 and a 403 are told apart. */
  async quota(accountId?: string | null): Promise<Record<string, unknown>> {
    const account = selectAccount(await this.accounts.list(), accountId);
    try {
      return await this.quotaWith(account, false);
    } catch (error) {
      // The chat path's one retry, here too: a cached access token Google has
      // stopped taking is a 401 that a fresh token fixes. Without it the
      // readiness read — and so every account row — said "must be
      // reconnected" until the cached token expired, up to an hour, while
      // the stored refresh token was fine (local lab, 2026-10-31).
      if (!(error instanceof AccountAuthenticationError) || !this.access.has(account.id)) throw error;
      this.access.delete(account.id);
      return this.quotaWith(account, true);
    }
  }

  private async quotaWith(account: AntigravityAccount, force: boolean): Promise<Record<string, unknown>> {
    const auth = await this.authFor(account, force);
    const project = await this.dependencies.project(auth);
    await this.persistProject(account.id, project.auth.refresh);
    const parts = parseRefreshParts(project.auth.refresh);

    try {
      const result = await (this.dependencies.quota ?? fetchQuotaSummary)({
        accessToken: project.auth.access!,
        endpoints: ANTIGRAVITY_ENDPOINT_FALLBACKS,
        ...(parts.managedProjectId ? { managedProjectId: parts.managedProjectId } : {}),
        ...(parts.projectId ? { projectId: parts.projectId } : {}),
        userAgent: buildAntigravityHarnessUserAgent(),
      });
      return { account_id: account.id, ...result };
    } catch (error) {
      const statuses = parseQuotaStatuses(error instanceof Error ? error.message : String(error));

      // A 403 and a 401 want opposite things said, and the standalone server
      // reported both as "access denied". A 403 is Google saying this account
      // is not entitled — reconnecting changes nothing and the operator should
      // use a different account. A 401 is a token it would not take, which a
      // reconnect does fix. Telling an operator to stop using an account that
      // only needed signing in again is the expensive mistake.
      if (statuses.includes(403)) throw new AccountAccessError(account.id, error);
      if (statuses.includes(401)) throw new AccountAuthenticationError(account.id, error);
      throw error;
    }
  }

  /**
   * Proves an account can generate before anything is written down.
   *
   * OAuth success is not model access: an account can refresh a token and
   * resolve a project and still be refused at generation. Cached, because this
   * runs in front of every interactive turn and the answer does not change
   * minute to minute.
   *
   * Only the *first* check blocks. Once an account has passed, an expired
   * answer is refreshed in the background: the quota read is a round trip to
   * Google, and blocking on it made the first thing said to Nova after five
   * idle minutes the slow one. An account that has since stopped working
   * fails the request itself, with its own error, a moment later — and the
   * background read records the failure for the next turn.
   */
  async ensureAvailable(accountId: string): Promise<void> {
    const until = this.availability.get(accountId);
    const now = this.dependencies.now();
    if (until !== undefined && until > now) return;
    if (until !== undefined) {
      if (!this.refreshing.has(accountId)) {
        this.refreshing.add(accountId);
        void this.checkAvailability(accountId)
          .catch(() => this.availability.delete(accountId))
          .finally(() => this.refreshing.delete(accountId));
      }
      return;
    }
    await this.checkAvailability(accountId);
  }

  private readonly refreshing = new Set<string>();

  private async checkAvailability(accountId: string): Promise<void> {
    await this.quota(accountId);
    this.availability.set(
      accountId,
      this.dependencies.now() + (this.options.availabilityTtlMs ?? 5 * 60_000),
    );
  }

  /** Every eligible account and whether it could take work now. */
  async readiness(): Promise<{
    data: AccountReadiness[];
    recommendedAccountId: string | null;
  }> {
    const accounts = await this.accounts.list();
    const eligible = accounts.filter(
      (account) => account.enabled && !account.verificationRequired && !account.accountIneligible,
    );

    const data = await Promise.all(
      eligible.map(async (account): Promise<AccountReadiness> => {
        // A cooling account is reported from its row rather than asked, which
        // is the whole point of a cooldown.
        if (!isUsable(account, this.dependencies.now())) {
          return {
            id: account.id,
            email: account.email,
            ready: false,
            cooldownUntil: account.cooldownUntil,
          };
        }
        try {
          return {
            id: account.id,
            email: account.email,
            ready: true,
            cooldownUntil: null,
            quota: await this.quota(account.id),
          };
        } catch (error) {
          // A 403 on the quota read is Google saying this account is not
          // entitled to Antigravity at all — permanent, and reconnecting
          // changes nothing (ADR 0032). Recorded on the row so the account
          // stops being offered work: two signed-in but unentitled accounts
          // otherwise sit in the pool 403-ing every job they are handed.
          // `upsert` clears the flag on a fresh consent, which is the one
          // thing that can change the answer.
          if (error instanceof AccountAccessError && !account.accountIneligible) {
            await this.accounts
              .patch(account.id, { accountIneligible: true })
              .catch(() => undefined);
          }
          return {
            id: account.id,
            email: account.email,
            ready: false,
            cooldownUntil: null,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );

    // Recommended only ever means "start a *new* chat here". Nothing moves an
    // existing conversation to another account.
    const ready = data.filter((status) => status.ready);
    const defaultId = accounts.find((account) => account.isDefault)?.id;
    return {
      data,
      recommendedAccountId: ready.find(({ id }) => id === defaultId)?.id ?? ready[0]?.id ?? null,
    };
  }

  /**
   * An access token for this account, refreshed if it is close to expiring.
   *
   * Coalesced: two turns starting together must not both spend a refresh, and
   * Google counts a refresh. The 60-second skew is what stops a token expiring
   * between the check and the response headers.
   */
  private async authFor(account: AntigravityAccount, force: boolean): Promise<OAuthAuthDetails> {
    const cached = this.access.get(account.id);
    if (!force && cached && cached.expires > this.dependencies.now() + 60_000) {
      return { type: 'oauth', refresh: cached.refresh, access: cached.access, expires: cached.expires };
    }

    const active = this.refreshes.get(account.id);
    if (active) return active;

    const refresh = (async (): Promise<OAuthAuthDetails> => {
      const secrets = await this.accounts.secrets(account.id);
      let refreshed: Awaited<ReturnType<GatewayDependencies['refresh']>>;
      try {
        refreshed = await this.dependencies.refresh(secrets.refreshToken);
      } catch (error) {
        // Said once, here: every caller sees only "must be reconnected", and
        // Google's own reason (invalid_grant, a network failure) is what tells
        // a dead grant from a passing fault.
        console.warn(`Antigravity refresh failed for ${account.id}: ${error instanceof Error ? error.message : String(error)}`);
        throw new AccountAuthenticationError(account.id, error);
      }

      const parts = parseRefreshParts(refreshed.refresh);
      const packed = formatRefreshParts({
        refreshToken: parts.refreshToken || secrets.refreshToken,
        ...(parts.projectId ?? secrets.projectId
          ? { projectId: parts.projectId ?? secrets.projectId! }
          : {}),
        ...(parts.managedProjectId ?? secrets.managedProjectId
          ? { managedProjectId: parts.managedProjectId ?? secrets.managedProjectId! }
          : {}),
      });

      const entry = { access: refreshed.access, expires: refreshed.expires, refresh: packed };
      this.access.set(account.id, entry);
      await this.accounts.rotate(account.id, {
        refreshToken: parseRefreshParts(packed).refreshToken,
      });
      return { type: 'oauth', ...entry };
    })();

    this.refreshes.set(account.id, refresh);
    try {
      return await refresh;
    } finally {
      if (this.refreshes.get(account.id) === refresh) this.refreshes.delete(account.id);
    }
  }

  /**
   * Holds the account for the duration of one generation.
   *
   * **This is not the same guard as the scheduler's pool, and both are
   * needed.** A tool job takes a `pool: 'antigravity'` slot from the Redis
   * ledger, which rations across the whole lab and survives a restart. But an
   * interactive turn from the Antigravity page is *not* a Job — it streams, so
   * it is answered inside the API process — and nothing in the ledger knows
   * about it. This queue is what stops two browser tabs generating on one
   * Google account at once, and it is also where the minimum interval between
   * starts is honoured.
   */
  private async acquire(account: AntigravityAccount): Promise<() => void> {
    const previous = this.accountQueues.get(account.id) ?? Promise.resolve();
    let resolveLease!: () => void;
    const lease = new Promise<void>((resolve) => {
      resolveLease = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => lease);
    this.accountQueues.set(account.id, tail);

    const finish = (): void => {
      resolveLease();
      void tail.finally(() => {
        if (this.accountQueues.get(account.id) === tail) this.accountQueues.delete(account.id);
      });
    };

    await previous.catch(() => undefined);

    const now = this.dependencies.now();
    // Re-read the row: the wait may have been long, and another process may
    // have learned a cooldown while this request sat in the queue.
    const current =
      (await this.accounts.list()).find((candidate) => candidate.id === account.id) ?? account;
    if (current.cooldownUntil !== null && current.cooldownUntil > now) {
      finish();
      throw new AccountCooldownError(account.id, current.cooldownUntil - now);
    }

    const waitMs = Math.max(
      0,
      (this.lastStarted.get(account.id) ?? 0) + (this.options.minIntervalMs ?? 1000) - now,
    );
    if (waitMs) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    this.lastStarted.set(account.id, this.dependencies.now());

    let released = false;
    return () => {
      if (released) return;
      released = true;
      finish();
    };
  }

  /**
   * Benches an account for as long as Google asked.
   *
   * Written to the row, not a field on this object: the API and the worker are
   * two processes, and a cooldown only one of them knows about is a cooldown
   * the other walks straight into.
   */
  private async recordCooldown(id: string, retryAfter: string | null): Promise<void> {
    await this.accounts.patch(id, {
      cooldownUntil: this.dependencies.now() + cooldownMsFrom(retryAfter),
      cooldownReason: 'rate-limit',
    });
  }

  /**
   * Re-wraps the body so the account is released on *every* terminal path.
   *
   * Close, error, cancel and abort all have to release it. Headers arriving is
   * not the generation being healthy — a body can stall after them — so the
   * timeout stays live through the stream and an abort cancels the reader
   * rather than leaving a socket and a lease behind.
   */
  private releaseWithResponse(
    response: Response,
    release: () => void,
    signal: AbortSignal,
  ): Response {
    if (!response.body) {
      release();
      return response;
    }

    const reader = response.body.getReader();
    let abort: (() => void) | undefined;
    const cleanup = (): void => {
      if (abort) signal.removeEventListener('abort', abort);
      release();
    };

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        abort = () => {
          void reader.cancel(signal.reason).catch(() => undefined);
          cleanup();
          controller.error(
            signal.reason ?? new DOMException('The operation was aborted', 'AbortError'),
          );
        };
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      },
      async pull(controller) {
        try {
          const result = await reader.read();
          if (result.done) {
            cleanup();
            controller.close();
          } else {
            controller.enqueue(result.value);
          }
        } catch (error) {
          cleanup();
          controller.error(error);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          cleanup();
        }
      },
    });

    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  /** Records whichever project Google resolved, so the next call skips the lookup. */
  private async persistProject(id: string, packedRefresh: string): Promise<void> {
    const parts = parseRefreshParts(packedRefresh);
    await this.accounts.rotate(id, {
      refreshToken: parts.refreshToken,
      ...(parts.projectId ? { projectId: parts.projectId } : {}),
      ...(parts.managedProjectId ? { managedProjectId: parts.managedProjectId } : {}),
    });
  }

  /**
   * Posts the envelope, trying the daily endpoint then production.
   *
   * **Only a 404 advances the list.** Any other status is Google's answer and
   * belongs to the caller; retrying a 429 or a 500 on the next host would turn
   * one rate limit into two.
   */
  private async sendWithFallback(
    envelope: Record<string, unknown>,
    auth: OAuthAuthDetails,
    signal?: AbortSignal,
  ): Promise<Response> {
    let failure: unknown;

    for (const endpoint of ANTIGRAVITY_ENDPOINT_FALLBACKS) {
      try {
        const response = await this.dependencies.send(
          `${endpoint}/v1internal:streamGenerateContent?alt=sse`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${auth.access}`,
              'Content-Type': 'application/json',
              'Accept-Encoding': 'gzip',
              'User-Agent': buildAntigravityHarnessUserAgent(),
            },
            body: JSON.stringify(envelope),
            ...(signal ? { signal } : {}),
          },
          { signal: signal ?? null, idleTimeoutMs: this.requestTimeoutMs },
        );
        if (response.status !== 404) return response;
        failure = new Error(`Antigravity endpoint ${endpoint} returned 404`);
      } catch (error) {
        if (signal?.aborted) throw error;
        failure = error;
      }
    }

    // Nothing was submitted on any endpoint, so this is an outage rather than
    // a failed generation — the distinction that decides whether the job is
    // parked or spends an attempt (ADR 0028).
    throw new UpstreamUnavailableError(
      failure instanceof Error ? failure.message : 'All Antigravity endpoints failed',
      failure,
    );
  }
}

/**
 * The wire body, built the way the Antigravity client builds it.
 *
 * Every step here exists because Google's private endpoint rejects or
 * misreads the payload without it, and the order is part of the contract:
 * sanitise for the target model, then apply the family's transforms, then
 * attach session metadata, then canonicalise key order.
 */
function buildEnvelope(
  source: GeminiPayload,
  resolved: ReturnType<typeof resolveModelForHeaderStyle>,
  project: string,
  scope: ReturnType<AgyRequestSessionStore['beginRequest']>,
): Record<string, unknown> {
  const request = structuredClone(source) as unknown as Record<string, unknown>;

  const generationConfig = {
    ...((request.generationConfig as Record<string, unknown> | undefined) ?? {}),
  };
  if (resolved.thinkingLevel) {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      thinkingLevel: resolved.thinkingLevel,
    };
  } else if (resolved.thinkingBudget !== undefined) {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      thinkingBudget: resolved.thinkingBudget,
    };
  }
  if (Object.keys(generationConfig).length) request.generationConfig = generationConfig;

  sanitizeCrossModelPayloadInPlace(request, { targetModel: resolved.actualModel });

  if (getModelFamily(resolved.actualModel) === 'claude') {
    applyClaudeTransforms(request, {
      model: resolved.actualModel,
      ...(resolved.thinkingBudget !== undefined
        ? { tierThinkingBudget: resolved.thinkingBudget }
        : {}),
      normalizedThinking: { includeThoughts: true },
      cleanJSONSchema: (schema) => {
        const cleaned = toGeminiSchema(schema);
        return cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)
          ? (cleaned as Record<string, unknown>)
          : {};
      },
    });
  } else {
    normalizeGeminiTools(request, {
      moveNumericConstraintsToDescription: /^gpt-/i.test(resolved.actualModel),
    });
    // Native grounding replaces the tool list rather than joining it. This is
    // why asking for search *and* custom functions is refused upstream instead
    // of quietly running without one of them.
    if (source.tools?.some((tool) => 'google_search' in tool)) {
      request.tools = [{ google_search: {} }];
    }
  }

  const metadata = buildAgyAgentRequestMetadata(
    scope.session,
    request,
    resolved.actualModel,
    scope.timestamp,
  );
  Object.assign(request, { sessionId: metadata.sessionId, labels: metadata.labels });
  orderAgyRequestPayloadInPlace(request);

  return {
    project,
    requestId: metadata.requestId,
    request,
    model: resolved.actualModel,
    userAgent: 'antigravity',
    requestType: 'agent',
  };
}
