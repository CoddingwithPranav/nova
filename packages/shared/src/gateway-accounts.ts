import {
  autoFor,
  DEFAULT_RECOVERY_SETTINGS,
  isInconclusiveCheck,
  isRecoverable,
  lightOf,
  recoveryNote,
  type AccountLight,
  type RecoveryRecordLike,
  type RecoverySettings,
} from './account-recovery.js';
import { accountProblemOf, type AccountMissing, type GatewayAccount, type GatewayRoster } from './gateway.js';

/**
 * Every gateway account's standing, computed once (docs/flow-accounts.md,
 * One status). The Overview, Settings → Gateway and the phone all read
 * `GET /gateway/account-status`, which is this function over three sources —
 * so they cannot disagree about who is signed out or flagged:
 *
 * - the **roster** carries what the gateway learned by working (a run meeting a
 *   signed-out profile, a cooldown, a recorded verdict);
 * - the **checks** (`AccountCheck` rows) carry what was tried — nightly, Check
 *   now, a sign-in's Finish, an Unflag, the worker's live watch;
 * - the **Flow limits** carry flags, which live nowhere else.
 */

/** Check states that need nobody. `signed_in` is a login just made or read off the jar. */
export const FINE_CHECK_STATES = new Set(['ok', 'signed_in', 'busy', 'unverified']);
/**
 * A fine check this recent outranks the roster's cached flag when the gateway
 * does not say when it saw the problem (`detail_at`, older gateways). When it
 * does, the newer of the two wins whatever their age.
 */
export const FRESH_FINE_MS = 15 * 60_000;

/**
 * The providers that sign in with one Google login. The operator's model, and
 * the right one: a Google login is one thing — Flow working means Gemini and
 * YouTube are signed in too, and none of them is signed in separately
 * (2026-10-18). Their rows share one verdict per profile.
 */
/** The account watch's word for a row the cached roster reads healthy again — never proof. */
export const LIVE_RECOVERY = 'Working again.';

export const GOOGLE_FAMILY: ReadonlySet<string> = new Set(['flow', 'gemini', 'youtube']);

/**
 * What a finished sign-in proves: the provider it was opened for — and, for a
 * Google provider, the whole Google login — never every provider the jar
 * happens to serve. A Facebook sign-in recorded "signed in" for Gemini, Flow,
 * ChatGPT, Qwen and TikTok on the same profile, and each flipped back the
 * moment the roster's own complaint outranked it (2026-10-18).
 */
export function signedInProviders(opened: string, served: readonly string[]): string[] {
  if (GOOGLE_FAMILY.has(opened)) return served.filter((provider) => GOOGLE_FAMILY.has(provider));
  return served.includes(opened) ? [opened] : [];
}

/** When the roster's problem with an account was seen, in ms — its verdict's time, else its detail's. */
function problemSeenAt(account: GatewayAccount): number | null {
  const seconds = account.verdict ? account.verdict_at : account.detail_at;
  return typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : null;
}

/** Whether a passing check outranks what the roster holds against the account: the newer one wins. */
function checkOutranks(check: AccountCheckLike, account: GatewayAccount, now: number): boolean {
  const seen = problemSeenAt(account);
  const checked = Date.parse(check.checkedAt);
  return seen !== null ? checked >= seen : now - checked < FRESH_FINE_MS;
}

/**
 * How recent a passing check must be for a row to say "ready". The roster is
 * a cached read that never contacts a provider, so a row with no check — or
 * an old one — read "ready" over a session that had expired days before;
 * the operator called the status "random" (2026-10-17).
 */
export const VERIFIED_MS = 24 * 3_600_000;

export const GATEWAY_PROVIDER_LABEL: Record<string, string> = {
  flow: 'Flow',
  gemini: 'Gemini',
  youtube: 'YouTube Studio',
  chatgpt: 'ChatGPT',
  qwen: 'Qwen',
  facebook: 'Facebook',
  'tiktok-ads': 'TikTok Ads Creative Studio',
};
export const GATEWAY_PROVIDER_ORDER = ['flow', 'gemini', 'youtube', 'chatgpt', 'qwen', 'facebook', 'tiktok-ads'];

export interface AccountCheckLike {
  provider: string;
  account: string;
  state: string;
  detail: string | null;
  checkedAt: string;
}

export interface FlowLimitLike {
  account: string;
  state: string;
  usable?: boolean;
  today?: number;
  flagged_until?: string | null;
  flag_reason?: string | null;
}

export type AccountStanding = 'signed_out' | 'flagged' | 'problem' | 'cooling' | 'busy' | 'ready';

/** What fixes it — the same button on the dashboard and the phone. */
export type AccountFix = 'sign_in' | 'unflag' | 'open_flow' | 'check' | 'none';

export interface AccountStatusRow {
  credentialId: string;
  provider: string;
  account: string;
  name: string;
  state: AccountStanding;
  fix: AccountFix;
  note: string;
  /** Renders on Flow today, for a Flow row. */
  today: number | null;
  /** When a flag lifts on its own. */
  until: string | null;
  checkedAt: string | null;
  /** Whether a real check passed within `VERIFIED_MS` — only then is a `ready` row known to work. */
  verified: boolean;
  /** Green works, yellow the lab is recovering it, red a person is needed (docs/account-recovery.md). */
  light: AccountLight;
  /** Whether automatic recovery applies to it — its own override, else its provider's switch. */
  auto: boolean;
  /** Its own override: null follows the provider's switch. */
  autoOverride: boolean | null;
  /** Whether this provider can be recovered automatically at all. */
  recoverable: boolean;
  /** What the recovery is doing, or why it stopped. */
  recoveryNote: string | null;
  recovery: RecoveryRecordLike | null;
  /** What it cannot make (its image or music tool did not run) — a fix for later, shown as an icon. */
  missing: AccountMissing[];
}

export interface AccountRecoveryInput {
  settings: RecoverySettings;
  records: RecoveryRecordLike[];
}

export interface AccountStatus {
  rows: AccountStatusRow[];
  /** Rows a person has to act on (red) — the phone's chip, the Overview's line. */
  needing: number;
  counts: Record<AccountStanding, number>;
  lights: Record<AccountLight, number>;
  /** Credentials whose gateway did not answer: their accounts are unknown, not fine. */
  unreachable: string[];
  readAt: string;
}

/** Standings a person must act on. Busy and cooling wait themselves out. */
export const NEEDS_PERSON: ReadonlySet<AccountStanding> = new Set(['signed_out', 'flagged', 'problem']);

function ago(iso: string, now: number): string {
  const minutes = Math.round((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

const LIGHT_RANK: Record<AccountLight, number> = { red: 0, yellow: 1, green: 2 };
const RANK: Record<AccountStanding, number> = { signed_out: 0, flagged: 1, problem: 2, cooling: 3, busy: 4, ready: 5 };

/** One gateway's accounts as rows, worst first. */
export function accountStatusRows(
  credentialId: string,
  roster: GatewayRoster | undefined,
  limits: FlowLimitLike[] | undefined,
  checks: AccountCheckLike[] | undefined,
  now = Date.now(),
  recovery: AccountRecoveryInput = { settings: DEFAULT_RECOVERY_SETTINGS, records: [] },
): AccountStatusRow[] {
  const out: AccountStatusRow[] = [];
  const records = new Map(
    recovery.records.filter((r) => r.credentialId === credentialId).map((r) => [`${r.provider}/${r.account}`, r]),
  );
  const flags = new Map((limits ?? []).map((a) => [a.account, a]));
  const lastCheck = new Map<string, AccountCheckLike>();
  for (const c of checks ?? []) {
    // A check that learnt nothing says nothing about the account (`isInconclusiveCheck`).
    if (isInconclusiveCheck(c.state, c.detail)) continue;
    const key = `${c.provider}/${c.account}`;
    const held = lastCheck.get(key);
    if (!held || Date.parse(c.checkedAt) > Date.parse(held.checkedAt)) lastCheck.set(key, c);
  }
  const providers = [...GATEWAY_PROVIDER_ORDER, ...Object.keys(roster?.providers ?? {}).filter((p) => !GATEWAY_PROVIDER_ORDER.includes(p))];
  for (const provider of providers) {
    for (const account of roster?.providers[provider]?.accounts ?? []) {
      const limit = provider === 'flow' ? flags.get(account.id) : undefined;
      const recorded = lastCheck.get(`${provider}/${account.id}`);
      // Real work that succeeded on it is the best check there is, and free.
      const worked = typeof account.ok_at === 'number' && account.ok_at > 0 ? account.ok_at * 1000 : 0;
      const check: AccountCheckLike | undefined =
        worked && (!recorded || worked > Date.parse(recorded.checkedAt))
          ? { provider, account: account.id, state: 'ok', detail: 'Worked', checkedAt: new Date(worked).toISOString() }
          : recorded;
      const fine = check !== undefined && FINE_CHECK_STATES.has(check.state);
      const freshFine = fine && checkOutranks(check, account, now);
      const problem = accountProblemOf(account);
      const row: AccountStatusRow = {
        credentialId,
        provider,
        account: account.id,
        name: account.label ?? account.email ?? account.id,
        state: 'ready',
        fix: 'none',
        note: check ? `${check.state === 'signed_in' ? 'Signed in' : check.detail === 'Worked' ? 'Worked' : 'Checked'} ${ago(check.checkedAt, now)}` : 'Not checked yet',
        today: typeof limit?.today === 'number' ? limit.today : null,
        until: null,
        checkedAt: check?.checkedAt ?? null,
        // A live watch's "Working again." is the roster's cached flags, not a
        // check: a jar Google had signed out read "ready" on it for days.
        verified: check !== undefined && fine && check.detail !== LIVE_RECOVERY && now - Date.parse(check.checkedAt) < VERIFIED_MS,
        light: 'green',
        auto: false,
        autoOverride: null,
        recoverable: isRecoverable(provider),
        recoveryNote: null,
        recovery: null,
        missing: account.missing ?? [],
      };
      if (limit?.state === 'flagged') {
        // Flags first: a flagged account is benched whatever else is true of it.
        row.state = 'flagged';
        row.fix = 'unflag';
        row.until = limit.flagged_until ?? null;
        row.note = `Flagged by Flow${limit.flag_reason ? ` (${limit.flag_reason})` : ''} — benched until ${limit.flagged_until ? new Date(limit.flagged_until).toLocaleString() : 'later'}`;
      } else if (account.suspended) {
        row.state = 'busy';
        row.note = 'A browser is open for it';
      } else if (freshFine) {
        // A sign-in, an unflag or a check newer than the roster's complaint: the complaint is stale.
      } else if (problem === 'signed_out' || check?.state === 'signed_out') {
        row.state = 'signed_out';
        row.fix = 'sign_in';
        row.note = check?.state === 'signed_out' && check.detail ? `Signed out — ${check.detail}` : 'Signed out — sign in to bring it back';
      } else if (problem === 'cooling') {
        row.state = 'cooling';
        row.note = 'Cooling down after the provider pushed back — it comes back by itself';
      } else if (problem === 'no_project' || check?.state === 'no_project') {
        row.state = 'problem';
        row.fix = 'open_flow';
        row.note = 'No Flow project — open Flow and make one';
      } else if (problem === 'page' || problem === 'error') {
        row.state = 'problem';
        row.fix = 'check';
        row.note = account.detail ? `Would not load — ${account.detail.slice(0, 140)}` : 'Not ready — check it';
      } else if (check && !fine && check.state !== 'flagged') {
        row.state = 'problem';
        row.fix = 'check';
        row.note = `${check.state === 'page' ? 'Would not load' : 'Could not be checked'} · ${ago(check.checkedAt, now)}`;
      }
      const record = records.get(`${provider}/${account.id}`);
      row.recovery = record ?? null;
      row.autoOverride = record?.auto ?? null;
      row.auto = autoFor(recovery.settings, provider, record);
      row.light = lightOf(row.state, row.auto, record);
      row.recoveryNote = row.recoverable ? recoveryNote(row.light, row.auto, record, recovery.settings) : null;
      out.push(row);
    }
  }
  shareGoogleLogin(out, now);
  return out.sort((a, b) => RANK[a.state] - RANK[b.state]);
}

/**
 * One Google login, one verdict. A profile whose login is shown to work — a
 * passing check or a finished job on Flow, YouTube or Gemini in the last day
 * — is signed in for all three: an unchecked YouTube row is verified by it,
 * and a Gemini row the gateway's own token refresh is failing on waits for
 * that refresh instead of asking for a sign-in that would change nothing.
 * Sixteen Gemini rows read "signed out" on nova while Flow rendered on every
 * one of those logins (2026-10-18). Only Flow's own signed-out verdict means
 * the login is gone. Mutates `rows`.
 */
function shareGoogleLogin(rows: AccountStatusRow[], now: number): void {
  const byAccount = new Map<string, AccountStatusRow[]>();
  for (const row of rows) {
    if (!GOOGLE_FAMILY.has(row.provider)) continue;
    const key = `${row.credentialId}/${row.account}`;
    byAccount.set(key, [...(byAccount.get(key) ?? []), row]);
  }
  for (const family of byAccount.values()) {
    if (family.some((row) => row.provider === 'flow' && row.state === 'signed_out')) continue;
    const proof = family
      .filter((row) => row.verified && row.checkedAt)
      .sort((a, b) => Date.parse(b.checkedAt!) - Date.parse(a.checkedAt!))[0];
    if (!proof) continue;
    const by = `${GATEWAY_PROVIDER_LABEL[proof.provider] ?? proof.provider} ${ago(proof.checkedAt!, now)}`;
    for (const row of family) {
      if (row === proof || row.verified) continue;
      if (row.state === 'ready') {
        row.verified = true;
        row.note = `Google login works (${by})`;
      } else if (row.provider === 'gemini' && (row.state === 'signed_out' || row.state === 'problem')) {
        row.state = 'cooling';
        row.fix = 'none';
        row.note = `Google login works (${by}) — the gateway is refreshing Gemini's own token`;
        row.light = lightOf(row.state, row.auto, row.recovery ?? undefined);
        row.recoveryNote = null;
      }
    }
  }
}

/** Every gateway's rows, with the counts every surface shows. */
export function accountStatusOf(rows: AccountStatusRow[], unreachable: string[] = [], now = Date.now()): AccountStatus {
  const counts: Record<AccountStanding, number> = { signed_out: 0, flagged: 0, problem: 0, cooling: 0, busy: 0, ready: 0 };
  for (const row of rows) counts[row.state] += 1;
  const lights: Record<AccountLight, number> = { red: 0, yellow: 0, green: 0 };
  for (const row of rows) lights[row.light] += 1;
  const sorted = [...rows].sort((a, b) => LIGHT_RANK[a.light] - LIGHT_RANK[b.light] || RANK[a.state] - RANK[b.state]);
  return { rows: sorted, needing: lights.red, counts, lights, unreachable, readAt: new Date(now).toISOString() };
}

/** One account in the sign-in queue: the provider and profile a sign-in opens. */
export interface SignInQueueItem {
  credentialId: string;
  provider: string;
  account: string;
  name: string;
}

/**
 * Every account a person has to sign in, in the order the queue walks them —
 * so Settings → Gateway can open the next one with one press instead of a
 * Sign in per row (operator, 2026-10-18: sixteen Google profiles to redo).
 * A Google login is one sign-in for Flow, Gemini and YouTube, so a profile
 * appears once for the family. Pure.
 */
export function signInQueue(rows: readonly AccountStatusRow[]): SignInQueueItem[] {
  const seen = new Set<string>();
  const out: SignInQueueItem[] = [];
  const order = (provider: string) => {
    const at = GATEWAY_PROVIDER_ORDER.indexOf(provider);
    return at === -1 ? GATEWAY_PROVIDER_ORDER.length : at;
  };
  const due = rows
    .filter((row) => row.fix === 'sign_in' || row.state === 'signed_out')
    .sort((a, b) => order(a.provider) - order(b.provider) || a.name.localeCompare(b.name));
  for (const row of due) {
    const family = GOOGLE_FAMILY.has(row.provider) ? 'google' : row.provider;
    const key = `${row.credentialId}/${family}/${row.account}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ credentialId: row.credentialId, provider: row.provider, account: row.account, name: row.name });
  }
  return out;
}

/**
 * Every account of one provider, to sign in one after another with Next —
 * the ones that need it first, then the rest, by name (operator, 2026-10-18:
 * "the same for Facebook"). Only the provider's own accounts: offering every
 * profile without a Facebook login listed fifteen where the operator had
 * five. For a Google provider it is the Google login, once per profile. Pure.
 */
export function providerSignInQueue(provider: string, credentialId: string, rows: readonly AccountStatusRow[]): SignInQueueItem[] {
  const family = (slug: string) => (GOOGLE_FAMILY.has(slug) ? 'google' : slug);
  const mine = rows.filter((row) => row.credentialId === credentialId && family(row.provider) === family(provider));
  const first = signInQueue(mine);
  const seen = new Set(first.map((item) => item.account));
  const rest = mine
    .filter((row) => !seen.has(row.account) && (seen.add(row.account), true))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((row) => ({ credentialId: row.credentialId, provider: row.provider, account: row.account, name: row.name }));
  return [...first, ...rest];
}

/**
 * Every account of every provider, signed in or not, for a person to look at
 * one by one and press Next — signing in only where it is needed (operator,
 * 2026-10-18: "show all the accounts one by one even if they are signed in").
 * Profile by profile: its Google login once (Flow, Gemini, YouTube), then
 * Qwen — which signs in with the same Gmail, so every Gmail profile gets a
 * Qwen stop even where Qwen has no account yet ("Gemini, Flow, Qwen should
 * also have the Gmail profile") — then ChatGPT, Facebook and TikTok where the
 * profile has them. Profiles needing a sign-in come first. Pure.
 */
/** Providers Every account leaves out: TikTok cannot be signed in from here for now (operator, 2026-10-18). */
export const EVERY_ACCOUNT_EXCLUDED: ReadonlySet<string> = new Set(['tiktok-ads']);

export function everyAccountQueue(
  credentialId: string,
  rows: readonly AccountStatusRow[],
  roster?: Pick<GatewayRoster, 'imported'>,
): SignInQueueItem[] {
  const mine = rows.filter((row) => row.credentialId === credentialId && !EVERY_ACCOUNT_EXCLUDED.has(row.provider));
  const imported = new Map((roster?.imported ?? []).map((profile) => [profile.id, profile]));
  const profiles = new Map<string, { name: string; rows: AccountStatusRow[] }>();
  for (const row of mine) {
    const held = profiles.get(row.account) ?? { name: row.name, rows: [] };
    held.rows.push(row);
    // The Google address names a profile best: it is what the operator signs in as.
    if (GOOGLE_FAMILY.has(row.provider)) held.name = row.name;
    profiles.set(row.account, held);
  }
  const needs = (held: { rows: AccountStatusRow[] }) => held.rows.some((row) => row.fix === 'sign_in' || row.state === 'signed_out');
  const order = [...profiles.entries()]
    .filter(([account]) => !account.startsWith('oauth') && account !== 'default')
    .sort(([, a], [, b]) => Number(needs(b)) - Number(needs(a)) || a.name.localeCompare(b.name));
  const out: SignInQueueItem[] = [];
  for (const [account, held] of order) {
    const has = (provider: string) => held.rows.find((row) => row.provider === provider);
    const google = held.rows.find((row) => GOOGLE_FAMILY.has(row.provider));
    const stop = (provider: string) => out.push({ credentialId, provider, account, name: held.name });
    if (google) stop(google.provider);
    const gmail = Boolean(google) || (imported.get(account)?.providers ?? []).some((slug) => GOOGLE_FAMILY.has(slug));
    if (has('qwen') || gmail) stop('qwen');
    for (const provider of GATEWAY_PROVIDER_ORDER) {
      if (GOOGLE_FAMILY.has(provider) || provider === 'qwen') continue;
      if (has(provider)) stop(provider);
    }
  }
  return out;
}
