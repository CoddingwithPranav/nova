import { FailureCode, ToolTransientError } from '@homelab/tool-sdk';
import { callGateway, WRAPPERS, type Gateway, type GatewayDeps, type WrapperPrefix } from './gateway.js';
import { providerName } from './errors.js';

/**
 * What the gateway says about itself, read before spending anything on it.
 *
 * `GET /health` is unauthenticated and cheap: it reports the keep-alive's
 * cached view of every chat provider — `ready`, `signed_out`, a `detail`,
 * and one line per account. `GET /<provider>/v1/accounts` is the live roster
 * with what the scheduler actually wants to know: how many accounts are
 * signed in, which are cooling, and for Flow how many credits each holds.
 *
 * The guide's rule (§A8): read `/health` before routing work, alert on
 * `signed_out`, and never poll `/<provider>/health` in a loop because it does
 * real work. Nothing here calls the per-provider health route.
 */

export interface GatewayAccountState {
  id: string;
  label?: string | null;
  email?: string | null;
  ready: boolean;
  /** Benched by the gateway after the provider rejected it; ~45 minutes. */
  cooling?: boolean;
  signedOut?: boolean;
  detail?: string | null;
  /** Flow only: the credit balance, or null when it could not be read. */
  credits?: number | null;
}

export interface GatewayProviderState {
  wrapper: WrapperPrefix;
  name: string;
  ready: boolean;
  signedOut: boolean;
  detail: string | null;
  accounts: GatewayAccountState[];
  /** How many accounts are signed in and not cooling. */
  usable: number;
  /**
   * Whether anything at all answered for this provider. False when `/health`
   * does not list it *and* its roster could not be read — an unknown, not a
   * "not ready", and a lane suggestion leaves an unknown lane alone.
   */
  known: boolean;
}

export interface GatewayHealth {
  /** The gateway answered at all. */
  up: boolean;
  status: string;
  providers: Record<WrapperPrefix, GatewayProviderState>;
  /** Flow's credits across every account, when Flow answered. */
  flowCredits: number | null;
  flowCreditsComplete: boolean;
  /** Which wrappers this build actually serves. */
  services: string[];
  checkedAt: string;
}

interface HealthBody {
  status?: string;
  services?: string[];
  providers?: Record<
    string,
    {
      ready?: boolean;
      signed_out?: boolean;
      detail?: string | null;
      accounts?: {
        account?: string;
        ready?: boolean;
        signed_out?: boolean;
        cooling?: boolean;
        detail?: string | null;
      }[];
    }
  >;
}

export interface AccountsBody {
  accounts?: {
    id?: string;
    label?: string | null;
    email?: string | null;
    ready?: boolean;
    cooling?: boolean;
    detail?: string | null;
    credits?: number | null;
  }[];
  total_credits?: number | null;
  credits_complete?: boolean;
  primary?: string | null;
}

/**
 * The gateway's own `/health`, unauthenticated. Not proxied through a wrapper
 * prefix, so it is the one call that does not go through `callGateway`.
 */
export async function readHealth(ctx: GatewayDeps, gateway: Gateway): Promise<HealthBody> {
  let response;
  try {
    response = await ctx.http.request(`${gateway.baseUrl}/health`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: ctx.signal,
      timeoutMs: 15_000,
      maxResponseBytes: 1024 * 1024,
    });
  } catch (cause) {
    throw new ToolTransientError(
      `Could not reach the AI gateway at ${gateway.baseUrl}: ${(cause as Error).message}`,
      cause,
      {
        code: FailureCode.UPSTREAM_DOWN,
        remediation:
          'Check the gateway is running (`./serve.sh status` on its machine), and that its host is in HTTP_ALLOWED_HOSTS if it is on a private address.',
      },
    );
  }
  if (response.status !== 200) {
    throw new ToolTransientError(
      `The AI gateway at ${gateway.baseUrl} answered ${response.status} to /health.`,
      undefined,
      {
        code: FailureCode.UPSTREAM_DOWN,
        remediation: 'The gateway is not healthy, or its tunnel answered in its place. Its own log says why.',
      },
    );
  }
  try {
    return JSON.parse(response.body?.toString('utf8') ?? '{}') as HealthBody;
  } catch (cause) {
    throw new ToolTransientError(`The AI gateway's /health is not JSON.`, cause);
  }
}

/** `GET /flow/v1/limits` — the gateway's own pacing state, read from memory. */
export interface FlowLimitsBody {
  per_account?: number;
  rest_seconds?: number;
  gap_seconds?: [number, number];
  usable_accounts?: number;
  total_per_batch?: number;
  remaining_now?: number;
  next_slot_at?: string | null;
  queued?: number;
  /** The accounts rendering right now, one entry each; an older build sent a count. */
  rendering?: string[] | number;
  render_seconds_estimate?: number;
  accounts?: {
    account?: string;
    /** The Google address this account is signed in as, when the gateway knows it. */
    email?: string | null;
    usable?: boolean;
    state?: string;
    used?: number;
    limit?: number;
    remaining?: number;
    resting_until?: string | null;
    next_slot_at?: string | null;
    /** Clips this account started in the rolling day. */
    today?: number;
    /** The last credit balance the gateway saw — before each clip, after each one, on a credit read. */
    credits?: number | null;
    credits_at?: string | null;
  }[];
}

/** The whole limits document; `readRoster` is the readiness slice of it. */
export async function readFlowLimits(ctx: GatewayDeps, gateway: Gateway): Promise<FlowLimitsBody> {
  return callGateway<FlowLimitsBody>(ctx, gateway, { wrapper: 'flow', path: '/v1/limits', timeoutMs: 20_000 });
}

/** The wrappers with a `GET /v1/accounts`: Qwen (one session) and AI Mode (the operator's Chrome) have none. */
const HAS_ROSTER: readonly WrapperPrefix[] = ['gemini', 'chatgpt', 'flow'];

/**
 * `GET /<wrapper>/v1/accounts`, for the wrappers that publish one.
 *
 * Not for Flow's readiness: Flow's version loads every account's project page
 * in a browser to read its credit balance, one account after another, and a
 * page that never shows the prompt box waits out the gateway's own timeout —
 * measured past three minutes for three accounts with Flow idle, while
 * `/flow/health` said all three were ready. Behind the Cloudflare tunnel that
 * is a 524 at 120 s every time. Use `readRoster` unless the credits are the
 * question.
 */
export async function readAccounts(
  ctx: GatewayDeps,
  gateway: Gateway,
  wrapper: WrapperPrefix,
): Promise<AccountsBody> {
  return callGateway<AccountsBody>(ctx, gateway, {
    wrapper,
    path: '/v1/accounts',
    timeoutMs: 150_000,
  });
}

/**
 * An account whose session has expired, whatever its `ready` flag says.
 *
 * Nova, 2026-09-20: nineteen Gemini profiles, fifteen of them reporting
 * `Gemini session unavailable: UNAUTHENTICATED - Session is not authenticated
 * or cookies have expired` — and **eleven of those fifteen were still
 * `ready: true`**. The account walk gets four attempts; drawing from a list
 * that is mostly dead, it spent all four on expired profiles and reported
 * "every Gemini account on the gateway is signed out" while four live ones
 * sat unused. The flag is not the truth here; the detail is.
 */
export function sessionExpired(detail: string | null | undefined): boolean {
  return /unauthenticated|cookies have expired|session (is )?(not authenticated|unavailable|missing|expired)/i.test(
    detail ?? '',
  );
}

/**
 * Which accounts can take work, cheaply. Flow's comes from `GET /flow/v1/limits`
 * — the video budget, read from memory — whose `usable` is "signed in and not
 * cooling". An account resting between batches is still usable: the gateway
 * queues its work rather than refusing it.
 */
export async function readRoster(
  ctx: GatewayDeps,
  gateway: Gateway,
  wrapper: WrapperPrefix,
): Promise<{ id: string; ready: boolean; cooling: boolean }[]> {
  if (wrapper === 'flow') {
    const limits = await readFlowLimits(ctx, gateway);
    // Best first: an account that can start a clip now, then the soonest
    // free, then the one with the fewest clips today. In the gateway's own
    // order the walk pinned the first *usable* account — usable ignores the
    // daily cap and the rest — so on nova (2026-09-29) a re-pinned scene sat
    // behind an account capped until the afternoon while thirteen idle ones
    // waited, and with one Flow lane every other channel waited behind it.
    const freeAt = (account: NonNullable<FlowLimitsBody['accounts']>[number]) => (account.next_slot_at ? Date.parse(account.next_slot_at) || 0 : 0);
    return (limits.accounts ?? [])
      .slice()
      .sort((a, b) => freeAt(a) - freeAt(b) || (a.today ?? 0) - (b.today ?? 0))
      .map((account) => ({
        id: account.account ?? '',
        ready: account.usable ?? false,
        cooling: false,
      }));
  }
  const roster = await readAccounts(ctx, gateway, wrapper);
  // Accounts whose last answer was a failure go last. The detail is the
  // gateway's note of it ("did not invoke its image generation tool"), and
  // in roster order the walk spent every attempt on the same three accounts
  // that never draw while fourteen clean ones sat unused — LittHam's sheet
  // failed that way three times running (nova, 2026-10-04). Stable, so the
  // gateway's own order holds within each group.
  return (roster.accounts ?? [])
    .map((account) => ({
      id: account.id ?? '',
      // An expired session is not ready, whatever the flag claims.
      ready: (account.ready ?? false) && !sessionExpired(account.detail),
      cooling: account.cooling ?? false,
      noted: Boolean(account.detail),
    }))
    .sort((a, b) => Number(a.noted) - Number(b.noted))
    .map(({ noted: _noted, ...account }) => account);
}

/**
 * One picture of the whole gateway, from `/health` plus each wrapper's
 * account roster. A wrapper whose roster fails to read is reported from
 * `/health` alone rather than failing the picture — the point is to say what
 * is usable, and a single wrapper being down is part of the answer.
 *
 * Flow's credits cost a browser page per account (see `readAccounts`), so they
 * are read only when `flowCredits` asks, and a failed read leaves them null
 * without making Flow unknown.
 */
export async function gatewayHealth(
  ctx: GatewayDeps,
  gateway: Gateway,
  options: { flowCredits?: boolean } = {},
): Promise<GatewayHealth> {
  const health = await readHealth(ctx, gateway);
  const services = health.services ?? [];
  const providers = {} as Record<WrapperPrefix, GatewayProviderState>;
  let flowCredits: number | null = null;
  let flowCreditsComplete = true;

  await Promise.all(
    WRAPPERS.map(async (wrapper) => {
      const cached = health.providers?.[wrapper];
      const state: GatewayProviderState = {
        wrapper,
        name: providerName(wrapper),
        ready: cached?.ready ?? false,
        signedOut: cached?.signed_out ?? false,
        detail: cached?.detail ?? null,
        accounts: (cached?.accounts ?? []).map((account) => ({
          id: account.account ?? '',
          ready: (account.ready ?? false) && !sessionExpired(account.detail),
          cooling: account.cooling ?? false,
          signedOut: (account.signed_out ?? false) || sessionExpired(account.detail),
          detail: account.detail ?? null,
        })),
        usable: 0,
        known: cached !== undefined,
      };

      if (services.length === 0 || services.includes(wrapper)) {
        if (HAS_ROSTER.includes(wrapper)) {
          try {
            if (wrapper === 'flow') {
              state.accounts = await readRoster(ctx, gateway, wrapper);
              if (options.flowCredits) {
                try {
                  const roster = await readAccounts(ctx, gateway, wrapper);
                  const credits = new Map((roster.accounts ?? []).map((account) => [account.id, account.credits ?? null]));
                  state.accounts = state.accounts.map((account) => ({ ...account, credits: credits.get(account.id) ?? null }));
                  flowCredits = roster.total_credits ?? null;
                  flowCreditsComplete = roster.credits_complete ?? true;
                } catch (cause) {
                  flowCreditsComplete = false;
                  ctx.logger?.warn(`Flow's credits could not be read: ${(cause as Error).message}`);
                }
              }
            } else {
              const roster = await readAccounts(ctx, gateway, wrapper);
              state.accounts = (roster.accounts ?? []).map((account) => ({
                id: account.id ?? '',
                label: account.label ?? null,
                email: account.email ?? null,
                ready: (account.ready ?? false) && !sessionExpired(account.detail),
                cooling: account.cooling ?? false,
                signedOut: sessionExpired(account.detail),
                detail: account.detail ?? null,
              }));
            }
            state.known = true;
            // A roster answered, so the provider is at least reachable; ready
            // when any account is.
            if (!cached) state.ready = state.accounts.some((account) => account.ready);
          } catch (cause) {
            // `/health` is the fallback; note why the live roster was not read.
            // A failed read is not "no provider" — it is unknown.
            state.detail = state.detail ?? `roster not read: ${(cause as Error).message}`;
            if (!cached) state.ready = false;
          }
        } else if (!cached) {
          // Qwen and AI Mode publish no roster — one session, or the
          // operator's own Chrome — and are known only from `/health`.
          state.detail = state.detail ?? 'Not reported by /health on this gateway build.';
        }
      } else {
        state.detail = 'Not served by this gateway build.';
      }

      state.usable = state.accounts.filter((account) => account.ready && !account.cooling).length;
      if (state.accounts.length === 0 && state.ready) state.usable = 1;
      providers[wrapper] = state;
    }),
  );

  return {
    up: true,
    status: health.status ?? 'unknown',
    providers,
    flowCredits,
    flowCreditsComplete,
    services,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * How many jobs a lane could run at once, from the guide's §A6 table:
 * ChatGPT one per account, Gemini two per account, Qwen one, Flow one per
 * usable account, Google AI Mode one.
 *
 * Flow used to be one for the whole gateway, from before the gateway queued
 * video itself. Now each account renders one at a time and the gateway paces
 * the batches, pauses and rests (integration.md, 2026-09-11), so one slot per
 * account keeps every account rendering and puts nothing on a profile the
 * gateway would not have put there anyway. A slot here is one video in
 * flight, queued or rendering.
 */
export function suggestedLaneSlots(health: GatewayHealth): Partial<Record<WrapperPrefix, number>> {
  const count = (wrapper: WrapperPrefix) => Math.max(0, health.providers[wrapper].usable);
  const suggestion: Partial<Record<WrapperPrefix, number>> = {};
  const set = (wrapper: WrapperPrefix, slots: number) => {
    // An unknown provider gets no suggestion: overwriting a working lane with
    // 0 because one roster read timed out would stop that provider's work.
    if (health.providers[wrapper].known) suggestion[wrapper] = Math.min(16, slots);
  };
  set('gemini', count('gemini') * 2);
  set('chatgpt', count('chatgpt'));
  set('qwen', Math.min(1, count('qwen')));
  set('flow', count('flow'));
  return suggestion;
}
