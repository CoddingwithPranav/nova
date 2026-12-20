import { z } from 'zod';

/**
 * Automatic account checks (docs/account-recovery.md).
 *
 * The worker's leader re-checks a gateway account that looks wrong — with the
 * same read-only probe as Check now, only in the gaps between generations —
 * so the operator hears about the ones that really need them and nothing
 * else. It never signs an account in: a sign-in stays with a person (Settings
 * → Gateway, or the phone's Accounts screen). Every surface shows one light:
 *
 * - **green** — it works (ready, busy, or cooling down on its own);
 * - **yellow** — the lab is on it: re-checking a "would not load" or an
 *   unconfirmed sign-out, or waiting out a Flow bench that lifts by itself;
 * - **red** — a person is needed: a re-check confirmed it signed out or
 *   without a Flow project, the re-checks ran out, or Auto is off.
 *
 * Pure: the worker decides with it, the API joins it into the status, and the
 * dashboard and the phone render it, so they cannot disagree.
 */

/** The providers whose accounts the lab can probe. Qwen has one session and no per-account probe. */
export const RECOVERABLE_PROVIDERS = ['flow', 'gemini', 'chatgpt'] as const;
export type RecoverableProvider = (typeof RECOVERABLE_PROVIDERS)[number];

export const isRecoverable = (provider: string): provider is RecoverableProvider =>
  (RECOVERABLE_PROVIDERS as readonly string[]).includes(provider);

export const recoverySettingsSchema = z.object({
  /** Auto per provider. Absent means on: an account connected later is watched without anyone turning it on. */
  auto: z.record(z.string(), z.boolean()),
  /** Re-checks of a "would not load" before it is handed to a person (red). */
  maxAttempts: z.number().int().min(1).max(10),
  /** Minutes before each next try, by attempt; the last repeats. */
  backoffMinutes: z.array(z.number().int().min(1).max(1440)).min(1).max(6),
});
export type RecoverySettings = z.infer<typeof recoverySettingsSchema>;

export const DEFAULT_RECOVERY_SETTINGS: RecoverySettings = { auto: {}, maxAttempts: 3, backoffMinutes: [15, 60, 240] };

export type RecoveryState = 'idle' | 'pending' | 'running' | 'waiting' | 'recovered' | 'needs_person';
export type RecoveryResult = 'recovered' | 'waiting' | 'needs_person' | 'failed' | 'busy';
export type AccountLight = 'green' | 'yellow' | 'red';

/** An `AccountRecovery` row, as the API sends it. */
export interface RecoveryRecordLike {
  credentialId: string;
  provider: string;
  account: string;
  /** null: follow the provider's switch. */
  auto: boolean | null;
  state: RecoveryState;
  attempts: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  lastStep: string | null;
  lastDetail: string | null;
  recoveredAt: string | null;
}

/** What one automatic re-check found. */
export interface RecoveryOutcome {
  result: RecoveryResult;
  step: string;
  detail: string;
  /** Epoch seconds: when a flagged Flow account's bench lifts. */
  flagged_until?: number | null;
}

/**
 * Whether a check found nothing out: the account was busy, the provider cannot
 * be probed, the page check ran out of time, or the gateway itself could not
 * be reached. None of those is the account's fault. Counted as strikes, a
 * cold Flow browser outlasting the 75 s probe and a gateway restart
 * (`ENOTFOUND gateway`) put five working Flow accounts at "needs a person"
 * while Flow rendered on every one of them (nova, 2026-10-17).
 */
export function isInconclusiveCheck(verdict: string, detail: string | null | undefined): boolean {
  if (verdict === 'busy' || verdict === 'unverified' || verdict === 'unreachable') return true;
  return verdict === 'error' && /did not finish in|could not reach|ENOTFOUND|ECONNREFUSED|ECONNRESET|socket hang up|gateway is short of memory/i.test(detail ?? '');
}

/**
 * A probe's verdict as an outcome. A confirmed sign-out or a missing Flow
 * project is a person's at once — re-checking would only say it again; a page
 * that would not load is worth another look.
 */
export function outcomeOfVerdict(verdict: string, detail: string | null | undefined): RecoveryOutcome {
  const words = detail?.trim() || null;
  // Not a try: nothing was learnt about the account. Look again later.
  if (isInconclusiveCheck(verdict, detail)) return { result: 'busy', step: 'check', detail: words ?? `The check answered ${verdict}` };
  switch (verdict) {
    case 'ok':
    case 'signed_in':
      return { result: 'recovered', step: 'check', detail: 'A re-check found it working' };
    case 'busy':
      return { result: 'busy', step: 'check', detail: words ?? 'The account was busy' };
    case 'signed_out':
      return { result: 'needs_person', step: 'check', detail: words ? `Signed out — ${words}` : 'Signed out — sign it in again' };
    case 'no_project':
      return { result: 'needs_person', step: 'check', detail: 'No Flow project — open Flow and make one' };
    default:
      return { result: 'failed', step: 'check', detail: words ?? `The check answered ${verdict}` };
  }
}

/** Whether the lab re-checks this account by itself. */
export function autoFor(settings: RecoverySettings, provider: string, record: Pick<RecoveryRecordLike, 'auto'> | undefined): boolean {
  if (!isRecoverable(provider)) return false;
  if (record?.auto === true || record?.auto === false) return record.auto;
  return settings.auto[provider] !== false;
}

/** Standings a person would otherwise have to fix. Busy and cooling wait themselves out. */
const PROBLEM = new Set(['signed_out', 'flagged', 'problem']);

/** The light for a row. */
export function lightOf(standing: string, auto: boolean, record: Pick<RecoveryRecordLike, 'state'> | undefined): AccountLight {
  if (!PROBLEM.has(standing)) return 'green';
  if (!auto || record?.state === 'needs_person') return 'red';
  return 'yellow';
}

export function backoffMinutesFor(settings: RecoverySettings, attempts: number): number {
  const steps = settings.backoffMinutes;
  return steps[Math.min(Math.max(attempts - 1, 0), steps.length - 1)] ?? 60;
}

/** The row after one try. `null` fields stay as they were. */
export function afterOutcome(
  record: Pick<RecoveryRecordLike, 'attempts'>,
  outcome: RecoveryOutcome,
  settings: RecoverySettings,
  now = Date.now(),
): Pick<RecoveryRecordLike, 'state' | 'attempts' | 'nextAttemptAt' | 'lastStep' | 'lastDetail'> & { recoveredAt?: string } {
  const base = { lastStep: outcome.step, lastDetail: outcome.detail };
  switch (outcome.result) {
    case 'recovered':
      return { ...base, state: 'recovered', attempts: 0, nextAttemptAt: null, recoveredAt: new Date(now).toISOString() };
    case 'waiting': {
      // A flagged Flow account: nothing is sent to it; look again when its bench lifts.
      const until = outcome.flagged_until ? outcome.flagged_until * 1000 : now + 6 * 3_600_000;
      return { ...base, state: 'waiting', attempts: 0, nextAttemptAt: new Date(Math.max(until, now + 60_000)).toISOString() };
    }
    case 'needs_person':
      return { ...base, state: 'needs_person', attempts: record.attempts + 1, nextAttemptAt: null };
    case 'busy':
      // Not a try: the gateway was not free. Look again on a later tick.
      return { ...base, state: 'pending', attempts: record.attempts, nextAttemptAt: new Date(now + 2 * 60_000).toISOString() };
    case 'failed': {
      const attempts = record.attempts + 1;
      if (attempts >= settings.maxAttempts) {
        return { ...base, state: 'needs_person', attempts, nextAttemptAt: null, lastDetail: `Checked ${attempts} times — ${outcome.detail}` };
      }
      return { ...base, state: 'pending', attempts, nextAttemptAt: new Date(now + backoffMinutesFor(settings, attempts) * 60_000).toISOString() };
    }
  }
}

/** Whether the worker should re-check this account now. */
export function isDue(
  standing: string,
  auto: boolean,
  record: Pick<RecoveryRecordLike, 'state' | 'nextAttemptAt'> | undefined,
  now = Date.now(),
): boolean {
  if (!auto || !PROBLEM.has(standing)) return false;
  if (record?.state === 'needs_person' || record?.state === 'running') return false;
  return !record?.nextAttemptAt || Date.parse(record.nextAttemptAt) <= now;
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** The words under a row: what the lab is doing about it, or why it needs a person. */
export function recoveryNote(light: AccountLight, auto: boolean, record: RecoveryRecordLike | undefined, settings: RecoverySettings): string | null {
  if (light === 'green') return null;
  if (!auto) return 'Automatic checks are off for this account';
  if (!record) return 'Will be re-checked in the next quiet gap';
  switch (record.state) {
    case 'running':
      return 'Re-checking now…';
    case 'waiting':
      return `Comes back by itself when Flow's bench lifts${record.nextAttemptAt ? ` (${clock(record.nextAttemptAt)})` : ''}`;
    case 'needs_person':
      return `Needs you: ${record.lastDetail ?? 'sign it in again'}`;
    default:
      return record.attempts > 0
        ? `Re-check ${record.attempts + 1} of ${settings.maxAttempts}${record.nextAttemptAt ? ` at ${clock(record.nextAttemptAt)}` : ''}`
        : 'Will be re-checked in the next quiet gap';
  }
}
