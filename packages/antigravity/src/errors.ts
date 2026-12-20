import { FailureCode, ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';

/**
 * Why an Antigravity request failed, and what the lab should do about it.
 *
 * The table lives here and nowhere else, for the same reason
 * `gateway-providers/src/errors.ts` exists: the provider states *what*
 * happened, and exactly one place decides whether that is worth another
 * attempt. The standalone server classified by HTTP status alone and got two
 * of them backwards — a `503` from a signed-out Google page read as a bad key,
 * and a cooldown read as permanent.
 *
 * It also fixes the debt the server's own maintenance notes flag: the quota
 * path used to decide "this account is denied" by matching `/\b(?:401|403)\b/`
 * against an error *message* from `auth-core`, which breaks the first time the
 * library rewords anything. Every error below is a class, and the class is
 * what is read.
 */

/** The shape every Antigravity error shares, so a route can answer in OpenAI's dialect. */
export interface AntigravityErrorShape {
  readonly statusCode: number;
  readonly code: string;
}

export class AccountCooldownError extends Error implements AntigravityErrorShape {
  readonly statusCode = 429;
  readonly code = 'account_cooldown';

  constructor(
    readonly accountId: string,
    readonly retryAfterMs: number,
    /** `quota`: every model's bucket is spent and `retryAfterMs` runs to its reset. */
    readonly reason: 'rate-limit' | 'quota' = 'rate-limit',
  ) {
    super(
      reason === 'quota'
        ? `Account ${accountId} has used its Antigravity quota on every model; it refreshes at ${new Date(Date.now() + retryAfterMs).toISOString()}`
        : `Account ${accountId} is cooling down for another ${Math.ceil(retryAfterMs / 1000)}s`,
    );
    this.name = 'AccountCooldownError';
  }
}

export class AccountAuthenticationError extends Error implements AntigravityErrorShape {
  readonly statusCode = 401;
  readonly code = 'account_reauthentication_required';

  constructor(
    readonly accountId: string,
    override readonly cause?: unknown,
  ) {
    super(`Account ${accountId} must be reconnected`);
    this.name = 'AccountAuthenticationError';
  }
}

export class AccountAccessError extends Error implements AntigravityErrorShape {
  readonly statusCode = 403;
  readonly code = 'account_access_denied';

  constructor(
    readonly accountId: string,
    override readonly cause?: unknown,
  ) {
    super(`Account ${accountId} is not entitled to Antigravity`);
    this.name = 'AccountAccessError';
  }
}

export class AccountRequestTimeoutError extends Error implements AntigravityErrorShape {
  readonly statusCode = 504;
  readonly code = 'account_request_timeout';

  constructor(readonly accountId: string) {
    super(`The model request on account ${accountId} timed out`);
    this.name = 'AccountRequestTimeoutError';
  }
}

export class AccountSelectionError extends Error implements AntigravityErrorShape {
  readonly statusCode = 400;
  readonly code = 'account_unavailable';

  constructor(message: string) {
    super(message);
    this.name = 'AccountSelectionError';
  }
}

export class UpstreamUnavailableError extends Error implements AntigravityErrorShape {
  readonly statusCode = 502;
  readonly code = 'upstream_unavailable';

  constructor(message: string, override readonly cause?: unknown) {
    super(message);
    this.name = 'UpstreamUnavailableError';
  }
}

export class UpstreamStatusError extends Error implements AntigravityErrorShape {
  readonly code: string;

  constructor(
    readonly statusCode: number,
    message: string,
    readonly body?: string,
  ) {
    super(message);
    this.name = 'UpstreamStatusError';
    this.code = `antigravity_${statusCode}`;
  }
}

export class ReasoningValidationError extends Error implements AntigravityErrorShape {
  readonly statusCode = 400;
  readonly code = 'unsupported_reasoning_effort';

  constructor(model: string, effort: string) {
    super(`${model} does not support reasoning effort ${effort}`);
    this.name = 'ReasoningValidationError';
  }
}

export class InvalidChatRequestError extends Error implements AntigravityErrorShape {
  readonly statusCode = 400;

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'InvalidChatRequestError';
  }
}

/** A model that answered with "no longer available" instead of an answer. */
export class ModelRetiredError extends Error implements AntigravityErrorShape {
  readonly statusCode = 400;
  readonly code = 'model_retired';

  constructor(
    readonly model: string,
    reply: string,
  ) {
    super(`${model} is retired: ${reply}`);
    this.name = 'ModelRetiredError';
  }
}

/** Google's own reasons for stopping short of an answer. */
const REFUSAL_FINISH_REASONS = new Set(['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT']);

export function isRefusalFinishReason(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && REFUSAL_FINISH_REASONS.has(reason);
}

export class ContentRefusedError extends Error implements AntigravityErrorShape {
  readonly statusCode = 400;
  readonly code = 'content_refused';

  constructor(readonly finishReason: string) {
    super(`Google refused the request (${finishReason})`);
    this.name = 'ContentRefusedError';
  }
}

/**
 * Turns one of the errors above into the worker's verdict.
 *
 * The two judgement calls worth stating:
 *
 * - **A cooldown is transient, and it carries its own wait.** `Retry-After` is
 *   the provider telling us exactly how long, and the worker waits the longer
 *   of that and the tool's own backoff.
 * - **A timeout is permanent.** Nothing here can tell whether the generation
 *   completed on Google's side after we stopped listening, and a retry that
 *   spends a second generation to find out is the expensive way to be wrong —
 *   the same call the media routes on the gateway make.
 */
export function classifyAntigravityError(error: unknown): ToolPermanentError | ToolTransientError {
  if (error instanceof AccountCooldownError) {
    return new ToolTransientError(error.message, error, {
      code: FailureCode.RATE_LIMITED,
      retryAfterMs: error.retryAfterMs,
      remediation: 'Google rate-limited this account. It recovers on its own.',
    });
  }

  if (error instanceof AccountAuthenticationError) {
    return new ToolTransientError(error.message, error, {
      code: FailureCode.SIGNED_OUT,
      remediation:
        'Open Antigravity in the lab and press Connect Google for this account. The job is parked until it answers.',
    });
  }

  if (error instanceof AccountAccessError) {
    return new ToolPermanentError(error.message, error, {
      remediation:
        'Google refused this account rather than this request: it has no Antigravity entitlement. Reconnecting will not change that — use another account.',
    });
  }

  if (error instanceof AccountRequestTimeoutError) {
    return new ToolPermanentError(error.message, error, {
      remediation:
        'The generation may already have been spent, so this is not retried automatically. Run it again if the quota is worth it.',
    });
  }

  if (error instanceof ContentRefusedError) {
    return new ToolPermanentError(error.message, error, {
      code: FailureCode.CONTENT_REFUSED,
      remediation: 'Google refused the prompt or its input. Edit the prompt.',
    });
  }

  if (error instanceof UpstreamUnavailableError) {
    return new ToolTransientError(error.message, error, {
      code: FailureCode.UPSTREAM_DOWN,
      remediation: 'Nothing was submitted. The job is parked until Google answers again.',
    });
  }

  if (error instanceof UpstreamStatusError) {
    // 5xx from Google's own edge is an outage; everything else is this request.
    return error.statusCode >= 500
      ? new ToolTransientError(error.message, error, { code: FailureCode.UPSTREAM_DOWN })
      : new ToolPermanentError(error.message, error);
  }

  if (error instanceof ModelRetiredError) {
    return new ToolPermanentError(error.message, error, {
      remediation: `Pick another model on this node — ${error.model} no longer answers.`,
    });
  }

  if (
    error instanceof ReasoningValidationError ||
    error instanceof InvalidChatRequestError ||
    error instanceof AccountSelectionError
  ) {
    return new ToolPermanentError(error.message, error);
  }

  return new ToolPermanentError(
    error instanceof Error ? error.message : 'Antigravity failed for an unrecognised reason',
    error,
  );
}

/** The HTTP shape an OpenAI-compatible route answers with. */
export function antigravityErrorResponse(error: unknown): {
  status: number;
  body: { error: { message: string; type: string; code: string | null } };
} {
  const shaped = error as Partial<AntigravityErrorShape> & { message?: string };
  const status =
    typeof shaped.statusCode === 'number' && shaped.statusCode >= 400 && shaped.statusCode <= 599
      ? shaped.statusCode
      : 500;

  return {
    status,
    body: {
      error: {
        message: status === 500 ? 'Internal server error' : (shaped.message ?? 'Request failed'),
        type: status === 500 ? 'server_error' : 'invalid_request_error',
        code: typeof shaped.code === 'string' ? shaped.code : null,
      },
    },
  };
}
