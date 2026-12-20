import { credential, errorCodeOf, FailureCode, ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import type { ToolHealth } from '@homelab/shared';
import { cooldownMsFrom, credentialAccountStore } from './accounts.js';
import {
  framesToCompletion,
  framesToThoughts,
  rawFinishReason,
} from './codec.js';
import {
  AccountCooldownError,
  ContentRefusedError,
  InvalidChatRequestError,
  ModelRetiredError,
  UpstreamStatusError,
  classifyAntigravityError,
  isRefusalFinishReason,
} from './errors.js';
import { frameFinished, readFrames } from './frames.js';
import { AntigravityGateway, quotaRecoversAt } from './gateway.js';
import { canonicalModel, DEFAULT_TEXT_MODEL, isRetiredModelReply } from './models.js';
import type { ReasoningEffort } from './reasoning.js';
import type { ChatContentPart, GeminiPayload } from './types.js';

/**
 * The lab's one way of putting a question to Google Antigravity.
 *
 * Unlike the gateway nodes, there is no separate server on the other side
 * of this seam: Antigravity is plain HTTPS with an OAuth token, so the
 * transport is this package, in this process (docs/adr/0032). What is the same
 * is the shape — schema, one call, a classified failure — and the rule that a
 * node never learns a provider detail the transport already owns.
 *
 * It lives here rather than in `tools/antigravity` because four nodes now ask
 * Antigravity a question — the chat node, the idea node, `insights.learn` and
 * `trends.research` — and a tool may not depend on another tool. Copying the
 * call three times is how three subtly different retry behaviours appear.
 */

/** Every Antigravity node picks its account the same way. */
export const antigravityCredentialField = credential('antigravity', {
  label: 'Google account',
  optional: true,
});

/**
 * Builds a transport over the account this job was given.
 *
 * The node's own `credentialId` wins, then the scheduler's pool assignment.
 * That ordering is what lets a node say "any connected account" and still be
 * handed one exclusively — chosen atomically with the reservation, so two jobs
 * are never pointed at the same Google account (docs/adr/0018).
 *
 * The store is read-only, which is the documented, bounded cost of a tool
 * holding values rather than a vault: see `credentialAccountStore`. A rotation
 * is logged rather than swallowed so it is not a silent surprise.
 */
/**
 * How long a generation may go quiet before the transport gives up.
 *
 * It is the *idle* budget — time between frames — not a total, and the
 * default sixty seconds is a chat-sized number. A capable model asked for a
 * whole episode (a style guide, three scenes, captions for four platforms)
 * thinks for longer than that before its first token: nova's idea node walked
 * off an exhausted `gemini-flash` onto a thinking model and then died on this
 * instead, reported as "The model request timed out" — permanent, because a
 * timeout may have spent the generation.
 *
 * Four minutes sits inside `idea.generate`'s own six-minute budget, so the
 * tool's timeout is still what bounds the job, and `ctx.signal` still cancels
 * the moment the operator asks.
 */
export const ASK_IDLE_TIMEOUT_MS = 4 * 60_000;

export async function resolveAccount(
  ctx: ToolContext,
  credentialId: string | undefined,
): Promise<{ gateway: AntigravityGateway; accountId: string }> {
  const chosen = credentialId ?? ctx.assignedCredentialId;
  if (!chosen) {
    throw new ToolPermanentError(
      'No Google Antigravity account was available for this run.',
      undefined,
      {
        remediation:
          'Open Antigravity in the lab and press Connect Google, then give that account at least one pool slot in Settings → Integrations.',
      },
    );
  }

  // The account a node names can be disconnected while every saved graph
  // still pins its id. The scheduler has assigned a pool member regardless,
  // so the run uses that and says so instead of failing over a name. This is
  // not the lab walking to a second account on a *failure* - it never does
  // that here - only on a credential that no longer exists.
  const assigned = ctx.assignedCredentialId;
  let account = chosen;
  let values: Readonly<Record<string, string>>;
  try {
    values = await ctx.credentials.get(chosen, 'antigravity');
  } catch (cause) {
    if (!assigned || assigned === chosen) throw cause;
    ctx.logger.warn(
      `The Antigravity account this node names (${chosen}) could not be opened, so the run is using ` +
        `the account the scheduler assigned it (${assigned}). Repoint the node.`,
    );
    values = await ctx.credentials.get(assigned, 'antigravity');
    account = assigned;
  }
  const store = credentialAccountStore(account, values, () => {
    ctx.logger.warn(
      'Google reissued this account’s refresh token during a node run. A node cannot write it back — press Test on the credential, or use the Antigravity page, to store it.',
      { credentialId: account },
    );
  });

  return { gateway: new AntigravityGateway(store, undefined, { requestTimeoutMs: ASK_IDLE_TIMEOUT_MS }), accountId: account };
}

/**
 * Runs the transport and turns whatever it throws into the worker's verdict.
 *
 * One wrapper rather than a try/catch per node, because the classification is
 * a property of the provider and not of the node — the same argument that puts
 * `classifyFailure` in `gateway-providers/src/errors.ts`.
 */
export async function classified<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw classifyAntigravityError(error);
  }
}

/**
 * Not probed.
 *
 * A health sweep that called Google would spend a token refresh a minute on
 * every connected account, for a status nobody is reading. The credential's
 * own **Test** button does the real check, which is a quota read — the only
 * one that proves an account can generate.
 */
export async function unprobedHealth(): Promise<ToolHealth> {
  return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
}

/**
 * Turns a non-ok response into the right kind of failure.
 *
 * This used to be one blanket `ToolPermanentError` for every status, which
 * made a rate limit fatal on the first attempt: the `Retry-After` the
 * transport had already parsed was thrown away, and the tool's own attempt
 * budget never applied because a permanent error is not retryable. With
 * Antigravity now the lab's only text provider, that turned a minute's wait
 * into a failed episode.
 *
 * - **429 is the provider saying "not yet"**, and it says how long. Routed
 *   through `AccountCooldownError` so it lands as `RATE_LIMITED` carrying
 *   `retryAfterMs`; the worker then waits the longer of that and the tool's
 *   own backoff.
 * - **5xx is Google's edge, not this request** — `UPSTREAM_DOWN`, which is a
 *   parking code, so an outage costs the job no attempts (docs/adr/0028).
 * - **Everything else is this request**, and permanent as before.
 *
 * What this deliberately does not do is remember the cooldown across jobs.
 * `resolveAccount` builds a fresh gateway per execution, so the transport's
 * own per-account throttle and the cooldown it records live and die with one
 * run; a durable one would mean a worker writing to the credential row, which
 * `credentialAccountStore` refuses on purpose. The scheduler's Redis
 * `antigravity` pool slot is what actually keeps two jobs off one account.
 */
function failureFor(response: Response, accountId: string, body: string): Error {
  if (response.status === 429) {
    return new AccountCooldownError(accountId, cooldownMsFrom(response.headers.get('retry-after')));
  }

  if (response.status >= 500) {
    return new UpstreamStatusError(
      response.status,
      `Antigravity answered ${response.status}.`,
      body.slice(0, 500),
    );
  }

  return new ToolPermanentError(
    `Antigravity answered ${response.status}.`,
    new Error(body.slice(0, 500)),
  );
}

/** Exported for the tests that hold the four cases above. */
export function antigravityHttpFailure(
  response: Response,
  accountId: string,
  body: string,
): Error {
  return classifyAntigravityError(failureFor(response, accountId, body));
}

/** Room for a long JSON plan from a thinking model — a mix, a story outline, a sequence of shots. */
export const LONG_REPLY_TOKENS = 32_768;

export interface AskAntigravityInput {
  /** Already rendered to text by the caller — `asText` for a node's `unknown`. */
  prompt: string;
  /** A real system instruction, not a prefix on the prompt. */
  system?: string | undefined;
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  webSearch?: boolean | undefined;
  /**
   * The output cap, thinking included. Unset is the upstream default, which a
   * long JSON plan from a thinking model ran past (nova, 2026-10-03: a lofi
   * plan arrived as a reply with no whole object in it).
   */
  maxTokens?: number | undefined;
  images?: ChatContentPart[] | undefined;
  /** Not proven upstream before this was added — see `ideas.reel-inspire`'s own fallback if a model refuses it. */
  audio?: ChatContentPart[] | undefined;
  /** A video data URI (`video_url`) — Gemini models read it; `ideas.reel-inspire` falls back without it on a refusal. */
  video?: ChatContentPart[] | undefined;
  credentialId?: string | undefined;
  /** Progress is the caller's, since only it knows what the step is called. */
  onProgress?: ((percent: number, message: string) => Promise<void> | void) | undefined;
}

export interface AskAntigravityResult {
  text: string;
  thoughts: string | null;
  accountId: string;
  requestedModel: string;
  effectiveModel: string;
  finishReason: string | null;
  usage: Record<string, number> | null;
  /** Wall-clock time the provider took, for the caller's metrics. */
  providerMs: number;
}

/**
 * One question, one answer.
 *
 * The whole stream is read and then parsed. A node returns one answer, so
 * there is nothing to stream it to — the interactive page is the caller that
 * needs tokens as they arrive, and it goes through the API instead.
 */
/**
 * What to ask when the model asked for is out of capacity.
 *
 * **A rate limit is per model, not per account.** Nova, 2026-09-20: every text
 * node in the lab defaults to `gemini-flash`, Google answered `429 Resource
 * exhausted` for it on every request for nine hours — while the *same account*
 * answered `claude-sonnet-4-6` instantly, and the quota endpoint reported all
 * four buckets 100% remaining. Benching the account was therefore the wrong
 * conclusion from the right signal, and it stalled every automation the lab
 * has.
 *
 * So a rate limit walks the *models* before it blames the account. This is
 * not the account walk ADR 0032 forbids — nothing is submitted on a 429, the
 * request never moves to another Google account, and the ladder ends on the
 * same account it started on.
 *
 * Ordered by likeness to the default: another Gemini tier first, since a
 * prompt written for one behaves on the next, then the other families.
 */
/**
 * The ladder walked on a rate limit — empty, since Gemini 3.8 Flash is the
 * one model Antigravity still serves (`SERVED_MODELS`, 2026-10-31). Every
 * rung it had is gone: 3.7/3.6 Flash and 3.1 Pro retired on 2026-10-12,
 * Claude and GPT-OSS leave on 2026-11-02. Walking to one now spends a call
 * to be refused, so a 429 goes straight to `untilQuotaRefreshes` and the
 * account is benched until Google's own reset. The mechanism stays: should
 * Antigravity serve a second model again, it is one entry here.
 */
export const MODEL_FALLBACKS: readonly string[] = [];

/** Whether this failure means "that model cannot answer — ask the next one". */
function isCapacityFailure(error: unknown): boolean {
  return (
    errorCodeOf(error) === FailureCode.RATE_LIMITED ||
    (error as { cause?: unknown } | null)?.cause instanceof ModelRetiredError
  );
}

export async function askAntigravity(
  ctx: ToolContext,
  input: AskAntigravityInput,
): Promise<AskAntigravityResult> {
  const question = input.prompt.trim();
  if (question === '') {
    throw new ToolPermanentError('There is nothing to ask — the prompt is empty.', undefined, {
      remediation: 'Type a question, or bind the prompt to an upstream node that produced one.',
    });
  }

  const images = input.images ?? [];
  const audio = [...(input.audio ?? []), ...(input.video ?? [])];
  const { gateway, accountId } = await resolveAccount(ctx, input.credentialId);

  // The model asked for, then the ladder — each tried once, none repeated.
  const asked = canonicalModel(input.model || DEFAULT_TEXT_MODEL);
  const ladder = [asked, ...MODEL_FALLBACKS.filter((model) => model !== asked)];
  let lastCapacityFailure: unknown = null;
  for (const [index, model] of ladder.entries()) {
    try {
      return await askOneModel(ctx, input, { gateway, accountId, model, images, audio });
    } catch (cause) {
      if (!isCapacityFailure(cause)) throw cause;
      if (index === ladder.length - 1) {
        // Out of models: the account really has nothing to serve with, and
        // the caller's retry or park is the right answer after all — benched
        // until its quota refreshes, not for a made-up minute.
        throw await untilQuotaRefreshes(ctx, gateway, accountId, cause);
      }
      lastCapacityFailure = cause;
      ctx.logger.warn(
        `Antigravity has no capacity for ${model} on this account (${(cause as Error).message}); asking ${ladder[index + 1]} instead`,
      );
    }
  }
  // Unreachable: the loop returns or throws on its last entry.
  throw lastCapacityFailure;
}

/**
 * The rate limit to report once every model on the account has said no,
 * carrying how long Google's own quota says to wait.
 *
 * A 429 here names no `Retry-After`, so the cooldown was always the default
 * minute — and with three accounts, one was always just off its minute, so
 * the processor never saw every account cooling and spent attempts instead of
 * parking (nova, 2026-10-06: six auto-retries, then failed). With the quota's
 * reset time on the row, a spent account stays benched until it can answer,
 * the job parks once all of them are, and the Antigravity watcher releases it
 * when the first one refreshes.
 */
async function untilQuotaRefreshes(
  ctx: ToolContext,
  gateway: AntigravityGateway,
  accountId: string,
  cause: unknown,
): Promise<unknown> {
  if (errorCodeOf(cause) !== FailureCode.RATE_LIMITED) return cause;
  try {
    const now = Date.now();
    const at = quotaRecoversAt(await gateway.quota(accountId), now);
    if (at === null || at - now <= 60_000) return cause;
    ctx.logger.warn(
      `Every model on this account is out of quota; it refreshes at ${new Date(at).toISOString()}`,
    );
    return classifyAntigravityError(new AccountCooldownError(accountId, at - now, 'quota'));
  } catch {
    // A quota read that fails leaves the rate limit as Google gave it.
    return cause;
  }
}

async function askOneModel(
  ctx: ToolContext,
  input: AskAntigravityInput,
  where: { gateway: AntigravityGateway; accountId: string; model: string; images: ChatContentPart[]; audio: ChatContentPart[] },
): Promise<AskAntigravityResult> {
  const question = input.prompt.trim();
  const { gateway, accountId, model, images, audio } = where;
  const attachments = [...images, ...audio];
  await input.onProgress?.(15, `Asking Antigravity (${model})`);
  const startedAt = Date.now();

  const result = await classified(() =>
    gateway.chat(
      {
        // Empty means the account default; the transport resolves it.
        model,
        messages: [
          ...(input.system ? [{ role: 'system' as const, content: input.system }] : []),
          {
            role: 'user' as const,
            content: attachments.length
              ? [{ type: 'text' as const, text: question }, ...attachments]
              : question,
          },
        ],
        stream: true,
        web_search: input.webSearch ?? false,
        ...(input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {}),
        ...(input.maxTokens ? { max_tokens: input.maxTokens } : {}),
      },
      accountId,
      ctx.signal,
    ),
  );

  await input.onProgress?.(70, 'Reading the answer');

  if (!result.response.ok) {
    const body = await classified(() => result.response.text());
    throw antigravityHttpFailure(result.response, accountId, body);
  }

  // Not `.text()`: that waits for the socket to close, and Google holds a
  // multimodal answer's connection open well past its own finish frame — a
  // real reel-inspire run answered in ~7s and then hung to the 4-minute
  // budget. Stop as soon as a candidate carries a finishReason, the same
  // signal `frameFinished` gives Nova's own streaming loop.
  const frames: GeminiPayload[] = [];
  await classified(async () => {
    for await (const frame of readFrames(result.response)) {
      frames.push(frame);
      if (frameFinished(frame)) break;
    }
  });
  if (frames.length === 0) {
    throw new ToolPermanentError('Antigravity closed the stream without sending a frame.', undefined, {
      remediation: 'Try again. If it repeats, press Test on the account to check its quota.',
    });
  }

  const finish = rawFinishReason(frames);
  // A refusal is the prompt's fault, on every account — never a reason to try
  // somebody else's, and never something to retry unchanged.
  if (isRefusalFinishReason(finish)) throw classifyAntigravityError(new ContentRefusedError(finish!));

  const completion = framesToCompletion(
    frames,
    `antigravity-${ctx.jobId}`,
    result.effectiveModel,
    Math.floor(startedAt / 1000),
  ) as unknown as {
    choices: { message: { content: string | null } }[];
    usage?: Record<string, number>;
  };
  const text = completion.choices[0]?.message.content ?? '';

  if (isRetiredModelReply(text)) {
    throw classifyAntigravityError(new ModelRetiredError(model, text.slice(0, 200)));
  }

  if (text === '' && input.webSearch) {
    // Search and custom tools are mutually exclusive upstream, and nothing
    // here sends tools — so an empty grounded answer is worth naming rather
    // than returning as a successful blank.
    throw classifyAntigravityError(
      new InvalidChatRequestError(
        'empty_grounded_answer',
        'The grounded search returned no answer. Ask again, or turn web search off.',
      ),
    );
  }

  return {
    text,
    thoughts: framesToThoughts(frames),
    accountId,
    requestedModel: result.requestedModel,
    effectiveModel: result.effectiveModel,
    finishReason: finish,
    usage: completion.usage ?? null,
    providerMs: Date.now() - startedAt,
  };
}
