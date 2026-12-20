import { errorCodeOf, FailureCode, isRetryable, retryAfterOf } from '@homelab/tool-sdk';

/**
 * What happens to a job that threw — decided in one pure function.
 *
 * `handleFailure` in `processor.ts` is the single place every outcome is
 * written, and it had no test: the rules it encodes (an outage parks and
 * gives the attempt back, a `Retry-After` beats the backoff ladder, six hours
 * of outage falls through to a failure, a non-idempotent tool does not retry
 * unless nothing was sent) were only ever exercised by running the whole
 * worker against a real database. Separating the decision from the writing
 * makes the rules testable without making a second execution path: the
 * processor still performs every effect.
 */

/** Codes that mean "nothing was submitted", so the job parks (ADR 0028). */
export const OUTAGE_CODES: readonly string[] = [FailureCode.UPSTREAM_DOWN, FailureCode.SIGNED_OUT];

export const OUTAGE_BACKOFF_CAP_MS = 15 * 60 * 1000;
/**
 * A manual `retry-failed` reuses the same Job row and its `attempts` count
 * (ADR 0022), so the exponential ladder below keeps climbing across every
 * operator retry on a job that keeps failing the same way — not just the
 * worker's own automatic attempts. Observed live: a Flow job retried by hand
 * several times in one evening backed off past seventeen minutes. Capped so
 * a job that keeps needing a human's help never makes them wait longer than
 * this for the next try.
 */
export const RETRY_BACKOFF_CAP_MS = 2 * 60 * 1000;

/**
 * How long a job may wait for an account to come off its quota.
 *
 * An outage longer than six hours means something else is wrong; a spent
 * quota does not — Antigravity's Claude/GPT bucket is *weekly*, and its reset
 * time is Google's own. Every account spent is a wait with a known end, so it
 * waits a week rather than failing at six hours (the operator's call,
 * 2026-10-07: use what is left, and wait when nothing is).
 */
export const QUOTA_PARK_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * When a parked job looks again on its own: soon at first, since most outages
 * are a restart, then every fifteen minutes. The gateway watcher releases it
 * within a minute of recovery either way — this is the fallback for an
 * upstream the watcher cannot see.
 */
export function outageBackoffMs(elapsedMs: number): number {
  if (elapsedMs < 2 * 60_000) return 60_000;
  if (elapsedMs < 10 * 60_000) return 2 * 60_000;
  if (elapsedMs < 30 * 60_000) return 5 * 60_000;
  return OUTAGE_BACKOFF_CAP_MS;
}

export interface FailureInputs {
  error: unknown;
  /** True once the operator's cancel flag or a `ToolCancelledError` is seen. */
  cancelled: boolean;
  attemptsBefore: number;
  idempotent: boolean;
  retry: { attempts: number; backoffMs: number };
  /** When this job first parked, if it is already parked. */
  parkedSince: Date | null;
  outageMaxMs: number;
  /**
   * True when a `RATE_LIMITED` failure should park like an outage: every
   * account in the tool's pool is counting down, so there is nowhere for a
   * retry to go and nothing was spent. With an account free the retry is
   * admitted onto that one instead, which is the ordinary path and the whole
   * point of excluding a cooling account from the pool (ADR 0032, amended).
   */
  everyAccountCooling?: boolean;
  now: number;
  /** Injected so the jitter is a fact in a test rather than a coin toss. */
  jitter?: () => number;
}

export type FailureVerdict =
  | { kind: 'cancelled' }
  | { kind: 'park'; delayMs: number; outageSince: Date; errorCode: string }
  | { kind: 'retry'; delayMs: number; attemptsUsed: number; errorCode: string; askedMs: number | null }
  | { kind: 'fail'; attemptsUsed: number; errorCode: string };

export function decideFailure(inputs: FailureInputs): FailureVerdict {
  if (inputs.cancelled) return { kind: 'cancelled' };

  const errorCode = errorCodeOf(inputs.error);
  const outageSince = inputs.parkedSince ?? new Date(inputs.now);
  const parkedFor = inputs.now - outageSince.getTime();

  // An outage parks the job instead of spending its attempts: the upstream
  // unreachable, or every account on it signed out. Six hours without a
  // recovery is long enough that something else is wrong, and it falls
  // through to the ordinary retry-or-fail below.
  const quotaSpent = errorCode === FailureCode.RATE_LIMITED && inputs.everyAccountCooling === true;
  const parks = OUTAGE_CODES.includes(errorCode) || quotaSpent;
  const ceiling = quotaSpent ? Math.max(inputs.outageMaxMs, QUOTA_PARK_MAX_MS) : inputs.outageMaxMs;
  if (parks && parkedFor < ceiling) {
    const asked = Math.min(retryAfterOf(inputs.error) ?? 0, OUTAGE_BACKOFF_CAP_MS);
    return {
      kind: 'park',
      delayMs: Math.max(outageBackoffMs(parkedFor), asked),
      outageSince,
      errorCode,
    };
  }

  const attemptsUsed = inputs.attemptsBefore + 1;
  const retryable =
    isRetryable(inputs.error, { idempotent: inputs.idempotent }) && attemptsUsed < inputs.retry.attempts;
  if (!retryable) return { kind: 'fail', attemptsUsed, errorCode };

  // Exponential backoff; an upstream that named its own recovery time wins
  // over the ladder, with jitter so a fleet of retries does not arrive
  // together and earn a second rate limit.
  const backoffMs = Math.min(inputs.retry.backoffMs * 2 ** (attemptsUsed - 1), RETRY_BACKOFF_CAP_MS);
  const askedMs = retryAfterOf(inputs.error);
  const jitter = inputs.jitter ?? Math.random;
  return {
    kind: 'retry',
    delayMs: Math.round(Math.max(backoffMs, askedMs ?? 0) * (1 + jitter() * 0.3)),
    attemptsUsed,
    errorCode,
    askedMs,
  };
}
