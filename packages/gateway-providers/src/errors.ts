import { FailureCode, ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import type { WrapperPrefix } from './gateway.js';

/**
 * What a gateway failure means, read off the gateway's own `code`.
 *
 * The gateway's consumer guide (`../gateway/docs/integration.md`, §A7)
 * gives every cause the same status and the same `code` on every route, and
 * says what a client should do about each. That table is reproduced here and
 * nowhere else. The HTTP status alone was what these nodes used to classify
 * on, and it was wrong in both directions: a `503 busy` — a slot will free up
 * in a minute — was reported as permanent, and a `401 signed_out` — the one
 * failure that needs a person — was reported as a wrong API key.
 *
 * Two body shapes carry the same information. The provider-specific routes
 * answer FastAPI's `{detail, code?}`; the OpenAI-shaped chat routes answer
 * `{error: {message, type, code, param}, detail, code}` with the same `code`
 * duplicated at the top level. Flow's synchronous `/v1/video/generate` is the
 * one route whose `detail` is an object, carrying the `job_id` to poll instead
 * of resubmitting.
 */

/** The `code` values the guide names. Anything else is classified by status. */
export type GatewayCode =
  | 'invalid_api_key'
  | 'signed_out'
  | 'not_found'
  | 'model_not_found'
  | 'conversation_not_found'
  | 'unsupported_content'
  | 'context_length_exceeded'
  | 'rate_limited'
  | 'blocked'
  | 'busy'
  | 'provider_unavailable'
  | 'no_account'
  | 'browser'
  | 'timeout'
  | 'upstream_error'
  | 'misconfigured'
  | 'not_implemented'
  | 'internal';

export interface GatewayFailure {
  status: number;
  code: string | null;
  /** The gateway's own words — it keeps the provider's message and the fix. */
  detail: string;
  /** The offending request field, when the OpenAI-shaped routes name one. */
  param: string | null;
  /** `Retry-After`, in milliseconds, when the gateway sent one. */
  retryAfterMs: number | null;
  /** Flow's `/v1/video/generate` names the job it is still running on a 504. */
  jobId: string | null;
  /**
   * The body was a JSON object — the gateway itself answered. A tunnel's error
   * page never is, whatever words it shares with the gateway's own message.
   */
  fromJson?: boolean;
}

/**
 * The codes the guide says to retry, after `Retry-After` with backoff.
 *
 * `rate_limited` and `blocked` are in this set on purpose: the guide's own
 * policy retries them, after at least a minute — a challenge clears itself
 * after 15–60 minutes and an exhausted quota returns. The floor is applied in
 * `classifyFailure`.
 */
const RETRYABLE = new Set([
  'busy',
  'provider_unavailable',
  'no_account',
  'browser',
  'timeout',
  'upstream_error',
  'rate_limited',
  'blocked',
]);

/**
 * The narrower set a quota-bound route may retry on.
 *
 * "Do not wrap quota-bound media routes in blind retries. A 504 on an image
 * may still have spent quota. Retry media at most once, and only for `busy` or
 * `provider_unavailable`." — §A7. `no_account` and `browser` are the same
 * shape as `provider_unavailable` (nothing was submitted), so they are in;
 * `timeout` and `upstream_error` are out, because the generation may have
 * happened.
 */
const RETRYABLE_ON_MEDIA = new Set(['busy', 'provider_unavailable', 'no_account', 'browser']);

/** The routes whose every submission spends quota or credits. */
export function isMediaRoute(path: string): boolean {
  return (
    path.startsWith('/v1/images/generations') ||
    path === '/v1/image' ||
    path === '/v1/music' ||
    path === '/v1/video' ||
    path === '/v1/video/generate' ||
    path === '/v1/research'
  );
}

/** Reads both error-body shapes into one record. Never throws. */
export function parseFailure(
  status: number,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  text: string,
): GatewayFailure {
  const failure: GatewayFailure = {
    status,
    code: null,
    detail: '',
    param: null,
    retryAfterMs: retryAfterMsOf(headerOf(headers, 'retry-after')),
    jobId: null,
  };
  if (text === '') return failure;

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      failure.detail = text.slice(0, 500);
      return failure;
    }
    body = parsed as Record<string, unknown>;
  } catch {
    failure.detail = text.slice(0, 500);
    return failure;
  }
  failure.fromJson = true;

  const error =
    body['error'] && typeof body['error'] === 'object'
      ? (body['error'] as Record<string, unknown>)
      : null;

  const code = body['code'] ?? error?.['code'];
  if (typeof code === 'string' && code !== '') failure.code = code;
  const param = error?.['param'];
  if (typeof param === 'string' && param !== '') failure.param = param;

  const detail = body['detail'];
  if (typeof detail === 'string') {
    failure.detail = detail;
  } else if (Array.isArray(detail)) {
    // FastAPI validation: a list of `{loc, msg}`.
    failure.detail = detail
      .map((issue) => {
        const record = issue as { loc?: unknown[]; msg?: string };
        const where = Array.isArray(record.loc) ? record.loc.join('.') : '';
        return where ? `${where}: ${record.msg ?? ''}` : (record.msg ?? '');
      })
      .filter(Boolean)
      .join('; ');
  } else if (detail && typeof detail === 'object') {
    // Flow's generate-and-wait 504: `{message, job_id}`.
    const record = detail as { message?: unknown; job_id?: unknown };
    if (typeof record.job_id === 'string') failure.jobId = record.job_id;
    failure.detail =
      typeof record.message === 'string' ? record.message : JSON.stringify(detail).slice(0, 500);
  } else if (typeof error?.['message'] === 'string') {
    failure.detail = error['message'] as string;
  } else {
    failure.detail = text.slice(0, 500);
  }

  if (failure.detail === '' && typeof error?.['message'] === 'string') {
    failure.detail = error['message'] as string;
  }

  // The old gateway said "Invalid API key" with no code; keep recognising it
  // so a downgrade does not read as a signed-out account.
  if (failure.code === null && status === 401 && /invalid api key/i.test(failure.detail)) {
    failure.code = 'invalid_api_key';
  }

  return failure;
}

function headerOf(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | null {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    if (Array.isArray(value)) return value[0] ?? null;
    return value ?? null;
  }
  return null;
}

/** `Retry-After` is seconds or an HTTP date; either becomes a delay. */
export function retryAfterMsOf(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - Date.now());
}

export interface ClassifyOptions {
  wrapper: WrapperPrefix;
  /** The path after the wrapper, for the message. */
  path: string;
  baseUrl: string;
  /** Whether this call spends quota, which narrows what may be retried. */
  media?: boolean;
  /** Which attempt this is, for the guide's `5 · 2^attempt` default wait. */
  attempt?: number;
}

/**
 * The guide's table, as an error the worker knows how to treat.
 *
 * A transient error carries the wait the gateway asked for; the worker takes
 * the longer of that and the tool's own backoff. A permanent error carries the
 * fix, because the guide is explicit that the only failure needing a person is
 * a signed-out account, and that one should be named as such.
 */
export function classifyFailure(
  failure: GatewayFailure,
  options: ClassifyOptions,
): ToolPermanentError | ToolTransientError {
  const { status, code } = failure;
  const media = options.media ?? isMediaRoute(options.path);
  const where = `${options.wrapper}${options.path}`;
  const detail = failure.detail || 'no detail given';
  const provider = providerName(options.wrapper);
  const health = `${options.baseUrl}/${options.wrapper}/health`;

  if (looksLikeTunnelPage(failure)) {
    return new ToolTransientError(
      `The AI gateway is not reachable through its tunnel (${status} for ${where}).`,
      undefined,
      {
        retryAfterMs: failure.retryAfterMs ?? defaultWaitMs(options.attempt),
        code: FailureCode.UPSTREAM_DOWN,
        remediation:
          'The tunnel answered instead of the gateway — the gateway machine is asleep or `serve.sh` is not running. Nothing was submitted; the node waits and resumes once the gateway is back.',
      },
    );
  }

  if (code === 'signed_out' || (status >= 500 && looksSignedOut(failure.detail))) {
    // Permanent to the tool — a retry now arrives at the same login form — but
    // coded, so the worker parks the job rather than failing it: the gateway
    // recovers the moment someone signs in, with no restart.
    return new ToolPermanentError(
      `Every ${provider} account on the gateway is signed out: ${detail}`,
      undefined,
      {
        code: FailureCode.SIGNED_OUT,
        remediation: `On the gateway machine, sign in to ${signInHost(options.wrapper)} in the browser profile the gateway drives. It recovers on its own — no restart — and ${health} reports ready when it has; the node waits and resumes then.`,
      },
    );
  }

  if (isContentRefusal(failure.detail) && (status === 400 || status === 422 || status === 200)) {
    return new ToolPermanentError(`${provider} refused this content: ${detail}`, undefined, {
      code: FailureCode.CONTENT_REFUSED,
      remediation:
        "The provider's content filter refused the prompt or its input image. It answers the same on every account — rephrase the prompt (named styles, brands, real people, film lines and song lyrics are the usual trigger).",
    });
  }

  if (code === 'invalid_api_key' || status === 401 || status === 403) {
    return new ToolPermanentError(`The gateway rejected the API key for ${where}.`, undefined, {
      remediation:
        "Open Settings → Gateway and check this gateway credential's API key matches the gateway's WRAPPER_API_KEY.",
    });
  }

  if (code === 'blocked') {
    return new ToolTransientError(
      `${provider} is challenging the gateway's account: ${detail}`,
      undefined,
      {
        retryAfterMs: Math.max(failure.retryAfterMs ?? 0, 60_000),
        code: FailureCode.RATE_LIMITED,
        remediation:
          'The gateway benches a challenged account for ~45 minutes and moves to the next one. Pace this provider — no bursts — and wait it out.',
      },
    );
  }

  if (code === 'rate_limited' || status === 429) {
    return new ToolTransientError(`${provider} rate-limited the gateway: ${detail}`, undefined, {
      retryAfterMs: Math.max(failure.retryAfterMs ?? 0, 60_000),
      code: FailureCode.RATE_LIMITED,
      remediation:
        'The account has used its quota for now. The retry waits at least a minute; if it keeps happening, add another account to the gateway or spread the work out.',
    });
  }

  if (code === 'busy') {
    return new ToolTransientError(
      `Every ${provider} slot on the gateway stayed busy for the whole queue wait.`,
      undefined,
      {
        retryAfterMs: failure.retryAfterMs ?? defaultWaitMs(options.attempt),
        remediation:
          'The scheduler lane for this provider allows more at once than the gateway does. Lower its slots in Settings → Integrations, or add an account to the gateway.',
      },
    );
  }

  if (code === 'provider_unavailable' || code === 'no_account' || code === 'browser') {
    return new ToolTransientError(
      `The ${provider} provider is unavailable right now: ${detail}`,
      undefined,
      {
        retryAfterMs: failure.retryAfterMs ?? defaultWaitMs(options.attempt),
        code: FailureCode.UPSTREAM_DOWN,
        remediation: `Usually a browser restarting, the extension reconnecting, or every account cooling down. ${health} says which. Nothing was submitted, so the retry is safe.`,
      },
    );
  }

  if (code === 'timeout' || status === 504) {
    if (media) {
      return new ToolPermanentError(
        `${provider} did not finish ${where} in time: ${detail}`,
        undefined,
        {
          remediation: failure.jobId
            ? `The gateway is still running it as job ${failure.jobId}. Poll that job rather than submitting again.`
            : 'The generation may have happened and spent quota anyway. Check the account before re-running.',
        },
      );
    }
    return new ToolTransientError(`The gateway timed out on ${where}: ${detail}`, undefined, {
      retryAfterMs: failure.retryAfterMs ?? defaultWaitMs(options.attempt),
    });
  }

  if (code === 'upstream_error' || status === 502) {
    if (media) {
      return new ToolPermanentError(
        `${provider} answered ${where} with something unexpected: ${detail}`,
        undefined,
        {
          remediation:
            'The web app may have changed under the gateway, or the generation may have happened and spent quota. Check the gateway log before re-running.',
        },
      );
    }
    return new ToolTransientError(`${provider} answered unexpectedly: ${detail}`, undefined, {
      retryAfterMs: failure.retryAfterMs ?? defaultWaitMs(options.attempt),
    });
  }

  if (code === 'model_not_found') {
    return new ToolPermanentError(`The gateway knows no such model for ${provider}: ${detail}`, undefined, {
      remediation: `Pick a model from the node's dropdown; ${options.baseUrl}/${options.wrapper}/v1/models lists what this gateway accepts.`,
    });
  }

  if (code === 'conversation_not_found') {
    return new ToolPermanentError(`That conversation no longer exists on the gateway: ${detail}`, undefined, {
      remediation:
        'Clear the conversation id on this node to start a new one. A conversation belongs to the provider it was created under.',
    });
  }

  if (code === 'context_length_exceeded') {
    return new ToolPermanentError(`The message is longer than ${provider} accepts: ${detail}`, undefined, {
      remediation: 'Shorten the prompt or the bound input — the gateway trims history, but a single message over budget is refused.',
    });
  }

  if (code === 'unsupported_content') {
    return new ToolPermanentError(`${provider} refused the message content: ${detail}`, undefined, {
      remediation: 'The chat routes take text only — no images or files in a message.',
    });
  }

  if (status === 404) {
    return new ToolPermanentError(
      `The gateway has no ${where}: ${detail}`,
      undefined,
      {
        remediation: `Either the route is missing on this gateway build, or the id in it (a job, a conversation, an account) is unknown. ${options.baseUrl}/docs lists what it serves.`,
      },
    );
  }

  if (status === 422 && media && isProviderHiccup(failure.detail)) {
    // The provider *itself* said to try again — Gemini's music tool answers
    // "Something went wrong while trying to generate the music. Please try
    // again" on accounts that are perfectly entitled, and the gateway relays
    // it as a 422. Not a prompt problem, and nothing was produced, so no
    // quota was spent: transient, and the gateway rotates to the next account
    // on the retry.
    return new ToolTransientError(`${provider} did not produce the media and asked to try again: ${detail}`, undefined, {
      retryAfterMs: failure.retryAfterMs ?? 15_000,
      remediation:
        'The provider\'s own answer says to try again. The gateway rotates accounts between attempts; if every account answers this way, the feature is unavailable to them today.',
    });
  }

  if (status === 422 || status === 400) {
    return new ToolPermanentError(
      `The gateway refused these parameters: ${detail}${failure.param ? ` (field: ${failure.param})` : ''}`,
      undefined,
      {
        remediation:
          status === 422 && media
            ? 'The provider answered but produced no media for this prompt. Retrying the same prompt usually fails the same way — change it.'
            : "Adjust the node's inputs — the provider does not accept this combination.",
      },
    );
  }

  if (code === 'not_implemented' || status === 501) {
    // A route the TS side can already call, built ahead of the Studio
    // screen it drives — retrying would just answer the same way forever.
    return new ToolPermanentError(`${provider} has not built this yet: ${detail}`, undefined, {
      remediation: 'Nothing was submitted. This needs a live discovery pass against a real account before it can run.',
    });
  }

  if (code === 'misconfigured') {
    return new ToolPermanentError(`The gateway is misconfigured: ${detail}`, undefined, {
      remediation: "Fix the gateway's .env on its machine; this is not something the lab can change.",
    });
  }

  if (status === 503) {
    // No code: an older gateway. Its message names the provider and the fix.
    return new ToolTransientError(`The ${provider} provider is unavailable: ${detail}`, undefined, {
      retryAfterMs: failure.retryAfterMs ?? defaultWaitMs(options.attempt),
      code: FailureCode.UPSTREAM_DOWN,
      remediation: `Open ${health} for the reason. Usually the provider's browser session has gone stale.`,
    });
  }

  if (status >= 500) {
    return new ToolTransientError(`The gateway answered ${status} for ${where}: ${detail}`, undefined, {
      retryAfterMs: failure.retryAfterMs ?? defaultWaitMs(options.attempt),
    });
  }

  return new ToolPermanentError(`The gateway answered ${status} for ${where}: ${detail}`);
}

/** Whether the guide's policy would retry this code at all, for callers that ask before acting. */
export function isRetryableCode(code: string | null, media = false): boolean {
  if (code === null) return false;
  return media ? RETRYABLE_ON_MEDIA.has(code) : RETRYABLE.has(code);
}

/** The guide's default: `5 · 2^attempt` seconds. */
function defaultWaitMs(attempt = 0): number {
  return 5_000 * 2 ** Math.max(0, attempt);
}

export function providerName(wrapper: WrapperPrefix): string {
  switch (wrapper) {
    case 'gemini':
      return 'Gemini';
    case 'flow':
      return 'Flow';
    case 'qwen':
      return 'Qwen';
    case 'chatgpt':
      return 'ChatGPT';
    case 'youtube':
      return 'YouTube Studio';
    case 'facebook':
      return 'Meta Business Suite';
    case 'tiktok-ads':
      return 'TikTok Ads Creative Studio';
  }
}

function signInHost(wrapper: WrapperPrefix): string {
  switch (wrapper) {
    case 'gemini':
      return 'gemini.google.com (Firefox)';
    case 'flow':
      return 'flow.google.com (Chrome, with the extension)';
    case 'qwen':
      return 'chat.qwen.ai (Firefox — it needs the cookies and the localStorage token)';
    case 'chatgpt':
      return 'chatgpt.com (Firefox)';
    case 'youtube':
      return 'youtube.com (Firefox, the same Google account Flow uses)';
    case 'facebook':
      return 'facebook.com (Firefox, inside the profile your Google account lives in)';
    case 'tiktok-ads':
      return 'ads.tiktok.com (Firefox)';
  }
}

/**
 * Whether a gateway failure is really "nobody is signed in".
 *
 * The gateway answers `401 signed_out` once its own health check has noticed,
 * but a generation route can reach the page first and come back with the
 * automation's own error — a wait for the composer's prompt box that ended on
 * an accounts.google.com sign-in URL. Deliberately narrow: misclassifying a
 * genuine transient failure as permanent discards work a retry would finish.
 */
export function looksSignedOut(detail: string): boolean {
  const text = detail.toLowerCase();
  return (
    text.includes('accounts.google.com') ||
    text.includes('/signin') ||
    text.includes('sign in') ||
    (text.includes('wait_for_selector') && text.includes('contenteditable'))
  );
}

/**
 * Whether a provider's own text is "try again" rather than a refusal.
 *
 * Read off the words the web app rendered, which the gateway keeps in its
 * detail. Deliberately narrow — "cannot", "not able", "policy" are refusals
 * and a retry would only repeat them.
 */
/**
 * Whether Gemini's image tool did not run on *this account*: the gateway says
 * so when an account is not entitled to image generation (it needs an 18+,
 * supported-country account) or answered in words instead. Another account
 * may well draw it — a VeggieTale character sheet failed outright on the
 * first account the gateway chose, with eighteen others unasked (nova,
 * 2026-10-03). A content refusal is still not this.
 */
export function isImageToolUnavailable(text: string): boolean {
  if (isContentRefusal(text)) return false;
  return /did not invoke its image generation tool|requires a signed-in 18\+ account/i.test(text);
}

/**
 * The account's image allowance is spent: ChatGPT's free plan answers "You've
 * hit the Free plan limit for image generations requests … resets in 11
 * hours", or that its image tool "has temporarily rate-limited further
 * generations". About the account, never the prompt — another account, or
 * another provider, can still draw it. On nova all ten ChatGPT accounts
 * answered this within four minutes and ten artworks failed as permanent
 * (2026-10-03).
 */
export function isImageQuotaSpent(text: string): boolean {
  if (isContentRefusal(text)) return false;
  return /plan limit for image|limit resets in|rate[- ]limited further generations|reached (your|the) (daily |image )?(generation )?limit|image generation limit/i.test(text);
}

export function isProviderHiccup(text: string): boolean {
  // A refusal ends with "Please edit your prompt and try again" — the words
  // of a hiccup, the meaning of a refusal. Walking the roster on it asked
  // three accounts the same question and got the same answer three times.
  if (isContentRefusal(text)) return false;
  return /try (your request )?again|something went wrong|hiccup|temporar(y|ily)|please retry|encounter(ing|ed) an error|try something else|having a hard time/i.test(text);
}

/**
 * Whether the provider refused the *content* — the prompt, or the image it
 * was given — rather than failing to produce it.
 *
 * Flow's words, verbatim from a refused scene: "I can't generate the video you
 * requested right now due to interests of third-party content providers.
 * Please edit your prompt and try again. You have not been charged". The
 * filter reads the prompt and the source frame, not the account, so every
 * account answers the same and a retry of the same input only repeats it.
 * Deliberately narrow: a false match would stop a retry that might succeed.
 */
export function isContentRefusal(text: string | null | undefined): boolean {
  if (!text) return false;
  return (
    /third[- ]party content (providers?|owners?)/i.test(text) ||
    /violat\w* (our|the|google'?s?|its) (content |usage |generative ai )?(polic|guideline|terms)/i.test(text) ||
    /(against|breaks?) (our|the) (content |usage )?(polic|guideline)/i.test(text) ||
    /can(no|')t (generate|create|make|help with) .{0,80}(policy|policies|guidelines|safety)/i.test(text) ||
    /\b(prompt|request|image) (was |has been )?(blocked|flagged|filtered)\b/i.test(text) ||
    /\bsafety (filter|system|guidelines?)\b/i.test(text) ||
    /\b(edit|change|rephrase) your prompt\b/i.test(text)
  );
}

/** Why the content was refused. The two need opposite recoveries. */
export type RefusalReason = 'safety' | 'originality';

/**
 * Which kind of refusal this is — and the whole reason the distinction
 * exists: the recoveries are opposites.
 *
 * An **originality** refusal ("interests of third-party content providers")
 * is about the *scene*: the character resembled something, so the fix keeps
 * the character and redraws its surroundings (`REFERENCE_REDESIGN_HINT`).
 *
 * A **safety** refusal ("harmful content related to minors") is about the
 * *character*. Applying the originality recovery to one is worse than doing
 * nothing: a run on nova drew a brand-new frame under an instruction that
 * said "keep the reference character exactly as shown", and Flow refused the
 * new frame in 2m36s for exactly the reason it refused the first.
 *
 * Read from the stored `NodeRun.error`, so nothing has to be threaded through
 * the processor to reach the orchestrator. Originality is the default: it is
 * the recovery that was already running, and misreading a safety refusal as
 * originality is the status quo rather than a new failure.
 */
export function refusalReason(text: string | null | undefined): RefusalReason {
  if (!text) return 'originality';
  return /\bminors?\b|\bchild(ren|ish)?\b|\bunderage\b|\bcsae\b|\bharmful content\b|\bsexual\b|\bnudity\b|\bself[- ]harm\b|\bviolen(ce|t)\b|\bgore\b|\bhate(ful)?\b|\bharassment\b|\bdangerous\b/i.test(
    text,
  )
    ? 'safety'
    : 'originality';
}

/**
 * Whether an error page came from the tunnel in front of the gateway rather
 * than from the gateway.
 *
 * With the desktop asleep or `serve.sh` stopped, Cloudflare answers for the
 * gateway: `530` (error 1033, no tunnel connected), or `502`/`521`–`523` with
 * its own HTML. None of them carries the gateway's `code`, and a `502` on a
 * media route used to read as "the provider answered unexpectedly — quota may
 * be spent", failing the node permanently. The request never reached the
 * gateway, so nothing was submitted and nothing was spent.
 */
export function looksLikeTunnelPage(failure: GatewayFailure): boolean {
  // ChatGPT's "Cloudflare is challenging this browser profile" is a JSON 503
  // from the gateway; matching its word "Cloudflare" called it the tunnel, and
  // a cover job parked and resumed every few minutes for ten days (nova).
  if (failure.code !== null || failure.fromJson) return false;
  if (failure.status === 530 || (failure.status >= 521 && failure.status <= 523)) return true;
  if (failure.status !== 502 && failure.status !== 503 && failure.status !== 504) return false;
  return /cloudflare|cf-ray|error code:? ?10\d\d|<!doctype html|<html/i.test(failure.detail);
}
