import { describe, expect, it } from 'vitest';
import {
  FailureCode,
  HttpNetworkError,
  ToolPermanentError,
  ToolTimeoutError,
  ToolTransientError,
} from '@homelab/tool-sdk';
import { decideFailure, outageBackoffMs, type FailureInputs } from './failure-decision.js';

/**
 * The one place every job outcome is decided, and until now the one with no
 * test. Each case here is a rule the lab depends on and a way a real run went
 * wrong: an outage that spent attempts, a `Retry-After` thrown away, a
 * refused connect that failed a publisher outright.
 */

const NOW = Date.UTC(2026, 8, 19, 12, 0, 0);

function decide(overrides: Partial<FailureInputs> = {}) {
  return decideFailure({
    error: new Error('something'),
    cancelled: false,
    attemptsBefore: 0,
    idempotent: true,
    retry: { attempts: 3, backoffMs: 1000 },
    parkedSince: null,
    outageMaxMs: 6 * 60 * 60 * 1000,
    now: NOW,
    jitter: () => 0,
    ...overrides,
  });
}

describe('decideFailure', () => {
  it('keeps a job parked past six hours while every account waits on its quota', () => {
    const spent = new ToolTransientError('every model spent', undefined, {
      code: FailureCode.RATE_LIMITED,
      retryAfterMs: 3 * 24 * 3600_000,
    });
    const verdict = decide({
      error: spent,
      everyAccountCooling: true,
      parkedSince: new Date(NOW - 2 * 24 * 3600_000),
    });
    expect(verdict.kind).toBe('park');
  });

  it('still fails an outage that outlasts six hours', () => {
    const verdict = decide({
      error: new ToolTransientError('away', undefined, { code: FailureCode.UPSTREAM_DOWN }),
      parkedSince: new Date(NOW - 7 * 3600_000),
      attemptsBefore: 2,
    });
    expect(verdict.kind).toBe('fail');
  });

  it('cancellation beats everything, including an outage code', () => {
    expect(
      decide({ cancelled: true, error: new ToolTransientError('gone', undefined, { code: FailureCode.UPSTREAM_DOWN }) }),
    ).toEqual({ kind: 'cancelled' });
  });

  it('parks an upstream outage without spending an attempt', () => {
    const verdict = decide({
      error: new ToolTransientError('the gateway is away', undefined, { code: FailureCode.UPSTREAM_DOWN }),
      attemptsBefore: 2,
    });

    expect(verdict.kind).toBe('park');
    // No attemptsUsed on a park at all: the attempt is given back, which is
    // what stops an overnight outage failing every node in two minutes.
    expect(verdict).not.toHaveProperty('attemptsUsed');
  });

  it('parks a signed-out provider too, and stretches the wait as the outage runs on', () => {
    const signedOut = new ToolTransientError('sign in', undefined, { code: FailureCode.SIGNED_OUT });

    const fresh = decide({ error: signedOut });
    const old = decide({ error: signedOut, parkedSince: new Date(NOW - 40 * 60_000) });

    expect(fresh).toMatchObject({ kind: 'park', delayMs: 60_000 });
    expect(old).toMatchObject({ kind: 'park', delayMs: 15 * 60 * 1000 });
  });

  it('stops parking after six hours and decides the ordinary way', () => {
    const verdict = decide({
      error: new ToolTransientError('still away', undefined, { code: FailureCode.UPSTREAM_DOWN }),
      parkedSince: new Date(NOW - 7 * 60 * 60 * 1000),
      attemptsBefore: 2,
    });

    // Attempts are spent, so this is the end of it rather than another park.
    expect(verdict).toEqual({ kind: 'fail', attemptsUsed: 3, errorCode: FailureCode.UPSTREAM_DOWN });
  });

  it('never lets a park wait longer than its cap, however long the upstream asked for', () => {
    const verdict = decide({
      error: new ToolTransientError('down', undefined, {
        code: FailureCode.UPSTREAM_DOWN,
        retryAfterMs: 4 * 60 * 60 * 1000,
      }),
    });

    expect(verdict).toMatchObject({ kind: 'park', delayMs: 15 * 60 * 1000 });
  });

  it('honours Retry-After over the backoff ladder', () => {
    const verdict = decide({
      error: new ToolTransientError('slow down', undefined, {
        code: FailureCode.RATE_LIMITED,
        retryAfterMs: 120_000,
      }),
    });

    expect(verdict).toMatchObject({ kind: 'retry', delayMs: 120_000, askedMs: 120_000 });
  });

  it('doubles the backoff per attempt and keeps the jitter inside 30%', () => {
    const second = decide({ error: new ToolTransientError('hiccup'), attemptsBefore: 1, jitter: () => 1 });

    // attempt 2: 1000 * 2^1 = 2000, plus the full jitter.
    expect(second).toMatchObject({ kind: 'retry', attemptsUsed: 2, delayMs: 2600 });
  });

  it('fails once the attempt budget is spent', () => {
    expect(decide({ error: new ToolTransientError('hiccup'), attemptsBefore: 2 })).toMatchObject({
      kind: 'fail',
      attemptsUsed: 3,
    });
  });

  it('never retries a permanent failure, whatever the budget', () => {
    expect(
      decide({ error: new ToolPermanentError('the prompt was refused', undefined, { code: FailureCode.CONTENT_REFUSED }) }),
    ).toMatchObject({ kind: 'fail', errorCode: FailureCode.CONTENT_REFUSED });
  });

  it('retries a timeout only where a repeat is safe', () => {
    const timeout = new ToolTimeoutError('job-1', 1000);

    expect(decide({ error: timeout, idempotent: true }).kind).toBe('retry');
    // A media generation may have spent the quota before the clock ran out.
    expect(decide({ error: timeout, idempotent: false }).kind).toBe('fail');
  });

  it('retries a connect that was refused even for a tool that publishes', () => {
    // Nothing reached the server, so nothing was posted. This used to arrive
    // as a plain "fetch failed", code UNKNOWN, and failed a publisher on
    // attempt one.
    const refused = new HttpNetworkError('Could not reach graph.facebook.com', false, 30_000);

    expect(decide({ error: refused, idempotent: false })).toMatchObject({
      kind: 'retry',
      errorCode: 'TRANSIENT',
      delayMs: 30_000,
    });
  });

  it('does not retry a lost response for a tool that publishes', () => {
    // The request was on the wire: the Reel may already be up.
    const lost = new HttpNetworkError('graph.facebook.com did not answer', true, undefined);

    expect(decide({ error: lost, idempotent: false }).kind).toBe('fail');
    expect(decide({ error: lost, idempotent: true }).kind).toBe('retry');
  });
});

describe('outageBackoffMs', () => {
  it('looks soon at first, since most outages are a restart', () => {
    expect(outageBackoffMs(0)).toBe(60_000);
    expect(outageBackoffMs(5 * 60_000)).toBe(2 * 60_000);
    expect(outageBackoffMs(20 * 60_000)).toBe(5 * 60_000);
    expect(outageBackoffMs(60 * 60_000)).toBe(15 * 60_000);
  });
});
