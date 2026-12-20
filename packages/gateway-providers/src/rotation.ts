import { ToolCancelledError, ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import type { Gateway } from './gateway.js';
import { readRoster } from './health.js';
import { isProviderHiccup } from './errors.js';
import { errorCodeOf, FailureCode } from '@homelab/tool-sdk';

/**
 * Trying a quota-bound Gemini route on each signed-in account in turn.
 *
 * The gateway rotates its accounts for media (§A6), and whether a Google
 * account can use a given tool is per account: music worked on one of three
 * accounts here and answered "Something went wrong … try again" on the other
 * two. Left to the gateway's rotation, a node lands on a failing account a
 * third of the time and reports a failure that a different account would not
 * have produced.
 *
 * So the node walks the roster itself: the first call is unpinned (the
 * gateway picks), and if the provider's own words say "try again", the next
 * call pins the next account not yet tried. Nothing was produced by a failed
 * attempt, so no quota was spent by it. Every attempt is logged with the
 * account it landed on, and the last error is the one reported.
 */
export interface AccountAttempt<T> {
  result: T;
  /** Which account produced it, when the answer says. */
  account: string | null;
  attempts: number;
}

export async function withAccountFallback<T extends { account?: string | null }>(
  ctx: ToolContext,
  gateway: Gateway,
  options: {
    wrapper: 'gemini' | 'chatgpt' | 'flow';
    label: string;
    /** The call. Receives the account to pin, or null to let the gateway choose. */
    run: (account: string | null) => Promise<T>;
    /** Whether a *successful* answer is really a "try again" — a 200 carrying no media and an apology. */
    isHiccup?: (result: T) => boolean;
    /**
     * Whether a thrown failure is worth trying on another account. Default:
     * a transient error whose message is the provider saying "try again".
     * Music widens it to any "did not invoke its music generation tool",
     * because whether the tool exists is itself per account.
     */
    walkOn?: (error: unknown) => boolean;
    /** How many accounts to try in all, including the unpinned first call. */
    maxAttempts?: number;
    /**
     * Accounts known to have done this before, best first (music remembers
     * the ones that made a track). Those still on the live roster are tried
     * first, the first of them pinned in place of the gateway's own choice; a
     * preferred account that has since left the roster is simply skipped.
     */
    prefer?: string[];
  },
): Promise<AccountAttempt<T>> {
  const maxAttempts = options.maxAttempts ?? 4;
  const tried = new Set<string>();
  let roster: string[] | null = null;
  let lastError: unknown = null;
  let attempts = 0;

  const nextAccount = async (): Promise<string | null> => {
    if (roster === null) {
      try {
        const accounts = await readRoster(ctx, gateway, options.wrapper);
        const live = accounts
          .filter((account) => account.ready && !account.cooling && account.id)
          .map((account) => account.id);
        const preferred = (options.prefer ?? []).filter((id, index, all) => live.includes(id) && all.indexOf(id) === index);
        roster = [...preferred, ...live.filter((id) => !preferred.includes(id))];
      } catch (cause) {
        ctx.logger.warn(`${options.label}: could not read the ${options.wrapper} roster to try another account: ${(cause as Error).message}`);
        roster = [];
      }
    }
    return roster.find((id) => !tried.has(id)) ?? null;
  };

  // With a preference, the first call is pinned to the best preferred account
  // on the roster rather than left to the gateway's rotation.
  let first: string | null = null;
  if (options.prefer?.length) {
    const candidate = await nextAccount();
    first = candidate && options.prefer.includes(candidate) ? candidate : null;
  }
  for (let pin: string | null = first; attempts < maxAttempts; ) {
    attempts += 1;
    if (pin) tried.add(pin);
    try {
      const result = await options.run(pin);
      const account = result.account ?? pin;
      if (account) tried.add(account);
      if (options.isHiccup?.(result)) {
        lastError = new ToolTransientError(
          `${options.label}: ${options.wrapper} answered without the media and asked to try again${account ? ` (account ${account})` : ''}.`,
          undefined,
          { retryAfterMs: 15_000 },
        );
        ctx.logger.warn(`${options.label}: attempt ${attempts} on ${account ?? 'the gateway\'s choice'} was a hiccup; trying another account`);
      } else {
        if (attempts > 1) ctx.logger.info(`${options.label}: succeeded on attempt ${attempts} (account ${account ?? 'unknown'})`);
        return { result, account, attempts };
      }
    } catch (cause) {
      if (cause instanceof ToolCancelledError) throw cause;
      // A signed-out *account* is a reason to try the next one, not to park:
      // the gateway says `signed_out` for whichever account it chose, and its
      // unpinned choice on nova was one of fifteen expired profiles while four
      // live ones sat beside it. Only once the roster is exhausted — every
      // ready account tried — is "every account is signed out" true, and the
      // last error, still coded SIGNED_OUT, parks the job then.
      // The gateway itself not answering is an outage, not an account's
      // answer: walking the roster against a dead gateway only spends the
      // attempt, and the walk's "every account answered try again" then
      // *failed* fourteen songs and a film's score that should have parked
      // (nova, 2026-10-03, a gateway restart). Thrown as it is, coded
      // UPSTREAM_DOWN, it parks and resumes when the gateway answers.
      if (errorCodeOf(cause) === FailureCode.UPSTREAM_DOWN) throw cause;
      const signedOut = errorCodeOf(cause) === FailureCode.SIGNED_OUT;
      const walk =
        signedOut ||
        (options.walkOn
          ? options.walkOn(cause)
          : cause instanceof ToolTransientError && isProviderHiccup((cause as Error).message));
      if (!walk) throw cause;
      lastError = cause;
      ctx.logger.warn(`${options.label}: attempt ${attempts}${pin ? ` on ${pin}` : ''} — ${(cause as Error).message}`);
    }

    pin = await nextAccount();
    if (pin === null) break;
    await ctx.reportProgress(12, `${options.label}: trying account ${pin} (${tried.size} did not answer)`);
  }

  if (lastError instanceof Error) {
    const tried_ = [...tried].join(', ') || "the gateway's choice";
    // A refusal on every account is a refusal; a "try again" on every account
    // is worth one more go later, when the gateway's rotation has moved on.
    // Gemini's music tool reports its own failure ("Sorry, something went
    // wrong", "I seem to be encountering an error") inside a 422 — a
    // permanent shape carrying a hiccup's words. On 2026-10-18 every account
    // answered that for minutes at a time and then made tracks again, so a
    // walk that ended on one is retried later, not failed.
    if (lastError instanceof ToolPermanentError && !isProviderHiccup(lastError.message)) {
      // The code carries through: every account signed out is the one case
      // that should park rather than fail, and it is only true here, after
      // the roster has been walked.
      const code = errorCodeOf(lastError);
      throw new ToolPermanentError(
        `${options.label}: every ${options.wrapper} account tried (${tried_}) ${code === FailureCode.SIGNED_OUT ? 'is signed out' : 'refused'}. Last: ${lastError.message}`,
        lastError,
        {
          ...(code === FailureCode.SIGNED_OUT || code === FailureCode.CONTENT_REFUSED ? { code } : {}),
          remediation:
            lastError.remediation ??
            'No signed-in account can do this right now. The provider\'s own words are above; the gateway response is kept in this node\'s metadata.',
        },
      );
    }
    throw new ToolTransientError(
      `${options.label}: every ${options.wrapper} account tried (${tried_}) answered "try again". Last: ${lastError.message}`,
      lastError,
      {
        retryAfterMs: 60_000,
        remediation:
          'The provider is refusing this feature on every account right now — usually a daily limit or a feature not enabled for them. It is retried once more later; otherwise try tomorrow or add an account that has the feature.',
      },
    );
  }
  throw new ToolPermanentError(`${options.label}: no account answered.`);
}
