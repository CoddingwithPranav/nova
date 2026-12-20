import { z } from 'zod';

/**
 * The AI gateway's operator surface, as the dashboard sees it through the
 * API (`/gateway/*`). The gateway itself lives in `gateway/` and answers
 * these under `/admin/sessions/*`; the API forwards them for the credential
 * the operator picked, after authenticating the operator.
 */

/**
 * Every provider a gateway profile can hold. One Google sign-in serves Flow,
 * Gemini and YouTube Studio; ChatGPT, Qwen and Facebook are optional extra
 * logins in the same profile (Facebook is signed in inside the profile the
 * Google account already lives in).
 */
export const GATEWAY_PROVIDERS = ['flow', 'gemini', 'youtube', 'chatgpt', 'qwen', 'facebook', 'tiktok-ads'] as const;
export type GatewayProvider = (typeof GATEWAY_PROVIDERS)[number];

/**
 * What a probe can find. `unverified` is a provider that cannot be tried at
 * all; `signed_in` is a session read off the jar (a Finish, or a probe whose
 * page check did not finish in time) — fine, but not a tried request.
 */
export const ACCOUNT_VERDICTS = ['ok', 'signed_in', 'signed_out', 'no_project', 'page', 'busy', 'error', 'unverified'] as const;
export type AccountVerdict = (typeof ACCOUNT_VERDICTS)[number];

/** What an account cannot make: `image`, `music` or `video`, since when (ISO-8601), and what the provider said. */
export const accountMissingSchema = z.object({ kind: z.string(), since: z.string(), detail: z.string().nullable().optional() });
export type AccountMissing = z.infer<typeof accountMissingSchema>;

/** `POST /gateway/:cred/accounts/:id/capable` — the operator fixed what the account could not make. */
export const clearMissingSchema = z.object({ provider: z.enum(GATEWAY_PROVIDERS), kind: z.enum(['image', 'music', 'video']) });

export const gatewayAccountSchema = z.object({
  id: z.string(),
  email: z.string().nullable().optional(),
  label: z.string().nullable().optional(),
  /** The Google account's photo, read by the exporter where the browser is signed in. */
  photo: z.string().nullable().optional(),
  ready: z.boolean(),
  started: z.boolean().optional(),
  signed_out: z.boolean(),
  cooling: z.boolean(),
  suspended: z.boolean(),
  detail: z.string().nullable().optional(),
  /**
   * When `detail` (or `signed_out`) was last set, epoch seconds. A check that
   * passed after it outranks it: without a time, a stale "UNAUTHENTICATED"
   * from a failed start beat every later passing check once the check was a
   * quarter-hour old, and rows flipped back to signed out (2026-10-18).
   */
  detail_at: z.number().nullable().optional(),
  /** When real work last succeeded on it, epoch seconds — counted as a passing check. */
  ok_at: z.number().nullable().optional(),
  /**
   * What actually *trying* this account last found — `null` until a
   * verification pass has run. Every other field here is computed without
   * doing any work, so an expired session reads as `ready` with the expiry in
   * `detail`; only this one is the result of a real call.
   */
  verdict: z.enum(ACCOUNT_VERDICTS).nullable().optional(),
  verdict_at: z.number().nullable().optional(),
  source_dir: z.string().nullable().optional(),
  runtime_dir: z.string().nullable().optional(),
  /**
   * What this account cannot make — the provider said its tool for it did not
   * run (not 18+ verified, not eligible). Kept by the gateway until the
   * account makes one, or the operator clears it; a person's fix, for later.
   */
  missing: z.array(accountMissingSchema).optional(),
});
export type GatewayAccount = z.infer<typeof gatewayAccountSchema>;

export const gatewaySessionSchema = z.object({
  id: z.string(),
  /**
   * The provider being signed in — or `oauth` for a browser opened on a
   * consent page, which belongs to no provider and has no profile of its own.
   */
  provider: z.union([z.enum(GATEWAY_PROVIDERS), z.literal('oauth')]),
  account: z.string(),
  /** The Gmail (or ChatGPT address) this profile is signed in as, when known. */
  email: z.string().nullable().optional(),
  target: z.enum(['source', 'runtime']),
  url: z.string(),
  started_at: z.number(),
  expires_at: z.number(),
  seconds_left: z.number(),
  browser_alive: z.boolean(),
  viewers: z.number(),
  /**
   * For an `oauth` session: the raw redirect Google sent to the listener
   * beside the browser, once it has. Null until then, and on every other
   * kind of session.
   */
  captured_callback: z.string().nullable().optional(),
  /** Whether that listener got the port. False means the paste route is the way. */
  capture_bound: z.boolean().optional(),
});
export type GatewaySession = z.infer<typeof gatewaySessionSchema>;

export const gatewayRosterSchema = z.object({
  providers: z.record(
    z.string(),
    z.object({
      label: z.string(),
      loaded: z.boolean(),
      /** Whether the provider keeps a browser profile of its own, where a challenge is cleared. */
      runtime: z.boolean(),
      accounts: z.array(gatewayAccountSchema),
    }),
  ),
  imported: z.array(
    z.object({
      id: z.string(),
      providers: z.array(z.string()),
      /** Providers this profile serves that have not loaded it yet — a restart away. */
      pending: z.array(z.string()),
      email: z.string().nullable().optional(),
      /** The operator's own name for the profile, when given one. */
      label: z.string().nullable().optional(),
    }),
  ),
  source_root: z.string().nullable(),
  restart_required: z.boolean(),
  session: gatewaySessionSchema.nullable(),
});
export type GatewayRoster = z.infer<typeof gatewayRosterSchema>;

export const openGatewaySessionSchema = z.object({
  provider: z.enum(GATEWAY_PROVIDERS),
  account: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'lower-case letters, digits and dashes'),
  target: z.enum(['source', 'runtime']).default('source'),
  /**
   * True to sign a brand-new profile in; false to open one that exists.
   *
   * They were the same request, and `display.open` creates whatever
   * directory it is handed — so a typo, a wrapper that failed to start, or an
   * id whose real directory lives under another root silently made an empty
   * profile instead of erroring, and then restarted the gateway to load it.
   */
  create: z.boolean().default(false),
});
export type OpenGatewaySessionInput = z.infer<typeof openGatewaySessionSchema>;

/** Check one account now: which provider's pool to try it in. */
export const checkGatewayAccountSchema = z.object({ provider: z.enum(GATEWAY_PROVIDERS) });
/** An account's own Auto switch for the automatic checks; null follows its provider's (docs/account-recovery.md). */
export const setGatewayAccountAutoSchema = z.object({ provider: z.enum(GATEWAY_PROVIDERS), auto: z.boolean().nullable() });

/**
 * What trying one account found — the same probe the nightly check runs,
 * recorded as an `AccountCheck` row so every screen that reads either agrees.
 */
export const gatewayAccountCheckSchema = z.object({
  provider: z.enum(GATEWAY_PROVIDERS),
  account: z.string(),
  /** `ok`, `signed_out`, `no_project`, `page`, `busy`, `unverified`, `error` — the gateway's word. */
  verdict: z.string(),
  detail: z.string().nullable(),
  checkedAt: z.iso.datetime(),
});
export type GatewayAccountCheck = z.infer<typeof gatewayAccountCheckSchema>;

/** Whether this lab can restart this gateway (only the container beside it). */
export const gatewayRestartableSchema = z.object({ restartable: z.boolean(), reason: z.string().nullable() });
export type GatewayRestartable = z.infer<typeof gatewayRestartableSchema>;

/** The operator's own name for an account; empty restores the detected address. */
export const renameGatewayAccountSchema = z.object({ label: z.string().max(60) });

export const gatewaySessionVerdictSchema = gatewaySessionSchema.extend({
  finished: z.literal(true),
  signed_in: z.boolean().nullable(),
  /**
   * Every Google address the profile's jar holds, read back after the
   * sign-in rather than taken from the cache written at import. More than
   * one is the state behind "signing one account in changed the others":
   * one profile keeps one cookie jar, and every wrapper reading it follows
   * whichever account Google calls default.
   */
  google_accounts: z.array(z.string()).optional(),
  providers: z.array(z.string()).optional(),
  restart_required: z.boolean(),
});
export type GatewaySessionVerdict = z.infer<typeof gatewaySessionVerdictSchema>;

export const gatewayImportTokenSchema = z.object({
  token: z.string(),
  expiresAt: z.iso.datetime(),
  /** The one-liner to run on the machine whose Firefox holds the sessions. */
  command: z.string(),
});
export type GatewayImportToken = z.infer<typeof gatewayImportTokenSchema>;

export const gatewayImportResultSchema = z.object({
  profiles: z.array(
    z.object({
      id: z.string(),
      providers: z.array(z.string()),
      action: z.enum(['added', 'replaced']),
      email: z.string().nullable().optional(),
      /** Other installed profiles signed in as the same address — one Gmail, two laptops. */
      same_account_as: z.array(z.string()).optional(),
    }),
  ),
  restart_required: z.boolean(),
});
export type GatewayImportResult = z.infer<typeof gatewayImportResultSchema>;

/**
 * What is actually wrong with an account, and therefore what would fix it.
 *
 * The dashboard used to ask one question — `signed_out || !ready ||
 * Boolean(detail)` — and answer it with one button, *Sign in*. On a real
 * roster that is wrong for most rows: 14 of 19 Flow accounts were
 * `signed_out: false, ready: false` because
 *
 *   Account 'xq4oyi7o-profile-11' has no Flow project and one could not be
 *   created. Open https://flow.google.com and make a project…
 *
 * Signing in cannot fix that, so the button never went away however many
 * times the operator signed in — the reported bug. The cause has to be read
 * out of the reason, because `ready: false` alone does not carry it.
 */
export const ACCOUNT_PROBLEMS = ['ok', 'busy', 'cooling', 'signed_out', 'no_project', 'page', 'error', 'unchecked'] as const;
export type AccountProblem = (typeof ACCOUNT_PROBLEMS)[number];

/** A missing Flow project, in the gateway's own words (`flow/client.py`'s `_identify`). */
const NO_PROJECT = /has no flow project|make a project|flow_accounts/i;

/**
 * Whether the provider said the session is gone. Matched on the words rather
 * than on `signed_out`, which no cached roster read ever sets: the gateway's
 * `state()` is documented "without doing any work", so an expired cookie is
 * reported as `ready: true` with the expiry in `detail` until something
 * actually tries the account.
 */
const SIGNED_OUT = /unauthenticated|cookies have expired|signed out|sign in|session is (missing|not authenticated)|login|not authorized/i;

export function accountProblemOf(account: GatewayAccount): AccountProblem {
  // A browser held open for this account is a person at work, not a fault.
  if (account.suspended) return 'busy';
  if (account.cooling) return 'cooling';
  // A recorded verdict is the result of actually trying the account, so it
  // outranks every field below it — all of which the gateway computes without
  // doing any work. `busy` is never recorded, and `unverified` means the
  // provider cannot be tried, so neither says anything about this account.
  // `signed_in` is fine, and not a problem of its own: returned raw, it
  // indexed the dashboard's problem table with a key it lacks and took the
  // whole Settings page down.
  if (account.verdict === 'signed_in') return 'ok';
  if (account.verdict && account.verdict !== 'busy' && account.verdict !== 'unverified') {
    return account.verdict;
  }
  const detail = account.detail ?? '';
  // The reason wins over the flags. `signed_out` is only ever set by a request
  // that really failed, so a cached row can carry an expiry in `detail` while
  // every flag still reads healthy.
  if (NO_PROJECT.test(detail)) return 'no_project';
  if (account.signed_out || SIGNED_OUT.test(detail)) return 'signed_out';
  if (detail) return 'page';
  if (account.ready) return 'ok';
  // A browser that has never started has not failed: Facebook and YouTube
  // report `ready: false` until first used, and that read "Not ready — check
  // it" on every account the operator had just signed in (2026-10-18).
  return account.started === false ? 'unchecked' : 'error';
}

/** Whether a person has to do something — anything but working, busy or cooling. */
export function accountNeedsPerson(account: GatewayAccount): boolean {
  const problem = accountProblemOf(account);
  return problem !== 'ok' && problem !== 'busy' && problem !== 'cooling' && problem !== 'unchecked';
}

/** Signing in is the fix for exactly one problem. Offering it for the others is the bug. */
export function accountCanSignIn(account: GatewayAccount): boolean {
  return accountProblemOf(account) === 'signed_out';
}

/** One account's result inside a verification pass. */
export const verifyResultSchema = z.object({
  provider: z.string(),
  account: z.string(),
  verdict: z.enum(ACCOUNT_VERDICTS),
  detail: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
});
export type VerifyResult = z.infer<typeof verifyResultSchema>;

/**
 * A verification pass: actually trying every account, reported as it goes.
 *
 * Minutes rather than seconds — a page load per browser account — so it is
 * polled rather than awaited. A response idle for 100 s behind Cloudflare is a
 * 524, which is why this is not one long request.
 */
export const verifyPassSchema = z.object({
  id: z.string(),
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  /** `provider/account` being tried right now, or null between and after. */
  running: z.string().nullable(),
  finished: z.boolean(),
  started_at: z.number(),
  finished_at: z.number().nullable(),
  results: z.array(verifyResultSchema),
});
export type VerifyPass = z.infer<typeof verifyPassSchema>;

/** The scratch profile an Antigravity consent opens in — never an account. */
const OAUTH_PROFILE = 'oauth-signin';
const GOOGLE_SLUGS: ReadonlySet<string> = new Set(['flow', 'gemini']);

export interface ProfileChoice {
  id: string;
  email: string | null;
  label: string | null;
  /** Holds a Google login, so "Continue with Google" is one click. */
  google: boolean;
  /** Already signed in to the provider being added: shown, not offered. */
  has: boolean;
}

/**
 * The existing profiles a ChatGPT or Qwen login could go into (Settings →
 * Gateway → Add account, and the phone's): every profile on the gateway,
 * Google ones first, the ones already holding that provider last. Both
 * providers offer "Continue with Google", so reusing a Google profile keeps
 * one person's accounts in one jar and the sign-in is a click.
 */
export function profilesForProvider(roster: GatewayRoster | undefined, provider: string): ProfileChoice[] {
  const byId = new Map<string, ProfileChoice>();
  for (const profile of roster?.imported ?? []) {
    byId.set(profile.id, {
      id: profile.id,
      email: profile.email ?? null,
      label: profile.label ?? null,
      google: profile.providers.some((slug) => GOOGLE_SLUGS.has(slug)),
      has: profile.providers.includes(provider),
    });
  }
  // A loaded account is a profile too, whatever the import list says.
  for (const [slug, entry] of Object.entries(roster?.providers ?? {})) {
    for (const account of entry.accounts) {
      const known = byId.get(account.id) ?? { id: account.id, email: account.email ?? null, label: account.label ?? null, google: false, has: false };
      if (GOOGLE_SLUGS.has(slug)) known.google = true;
      if (slug === provider) known.has = true;
      byId.set(account.id, known);
    }
  }
  byId.delete(OAUTH_PROFILE);
  return [...byId.values()].sort(
    (a, b) => Number(a.has) - Number(b.has) || Number(b.google) - Number(a.google) || a.id.localeCompare(b.id),
  );
}

/**
 * Every channel the gateway's signed-in profiles can post to: a YouTube
 * channel per Google account (brand channels too), a Facebook Page per
 * Facebook login. `credentialId` is set when the lab already has a channel
 * credential for it (`youtube-studio` / `facebook-studio`).
 */
export const gatewayChannelSchema = z.object({
  platform: z.enum(['YOUTUBE', 'FACEBOOK']),
  account: z.string(),
  id: z.string(),
  name: z.string().nullable(),
  handle: z.string().nullable().optional(),
  avatarUrl: z.string().nullable().optional(),
  credentialId: z.string().nullable(),
});
export type GatewayChannel = z.infer<typeof gatewayChannelSchema>;

export const gatewayChannelsSchema = z.object({
  channels: z.array(gatewayChannelSchema),
  /** Accounts the gateway could not list, and why - a signed-out profile, say. */
  problems: z.array(z.object({ platform: z.string(), account: z.string(), detail: z.string() })),
});
export type GatewayChannels = z.infer<typeof gatewayChannelsSchema>;

/** `POST /gateway/:cred/channels` - make a channel credential for each picked channel. */
export const addGatewayChannelsSchema = z.object({
  channels: z
    .array(
      z.object({
        platform: z.enum(['YOUTUBE', 'FACEBOOK']),
        account: z.string().min(1),
        id: z.string().min(1),
        name: z.string().nullable().optional(),
        /** What discovery saw, kept on the credential so Performance can show the channel's face and link. */
        handle: z.string().nullable().optional(),
        avatarUrl: z.string().nullable().optional(),
      }),
    )
    .min(1)
    .max(50),
  category: z.string().max(40).optional(),
});
export type AddGatewayChannels = z.infer<typeof addGatewayChannelsSchema>;

/**
 * `POST /gateway/:cred/channels/create` - create a brand-new channel/Page
 * inside an already-connected gateway account, through the gateway's own
 * `/youtube/v1/channels/create` / `/facebook/v1/pages/create` routes
 * (`docs/browser-publishing.md`): YouTube's `youtube.com/account` "Create a
 * new channel" link, Facebook's classic `facebook.com/pages/creation/` form.
 */
export const createGatewayChannelSchema = z.object({
  platform: z.enum(['YOUTUBE', 'FACEBOOK']),
  /** The signed-in gateway account (Firefox profile) to create it under — one of `GatewayChannel.account`. */
  account: z.string().min(1),
  name: z.string().min(1).max(100),
  /** Facebook Page category; ignored for YouTube. */
  category: z.string().max(60).optional(),
});
export type CreateGatewayChannel = z.infer<typeof createGatewayChannelSchema>;
