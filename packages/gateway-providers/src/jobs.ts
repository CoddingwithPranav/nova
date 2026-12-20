import {
  errorCodeOf,
  FailureCode,
  ToolCancelledError,
  ToolPermanentError,
  ToolTransientError,
  type ToolContext,
} from '@homelab/tool-sdk';
import { gatewayFailureOf, gatewayRequest, POLL_TIMEOUT_MS, type Gateway, type WrapperPrefix } from './gateway.js';
import { readFlowLimits, readRoster } from './health.js';
import { isContentRefusal } from './errors.js';

/**
 * Waiting on work the gateway runs asynchronously.
 *
 * Three routes are async and all three share one shape: a `202 {id, status}`
 * from the submit, then `GET /<wrapper>/<collection>/{id}` until a terminal
 * status. Video is `/v1/video`, Flow Music is `/v1/music`, Gemini's deep
 * research is `/v1/research`; what differs between them is only which field the
 * finished job carries the answer in.
 *
 * The loop is the same shape as `packages/kaggle`'s: cancellation first,
 * deadline second, status third — and a failed *status read* is retried rather
 * than treated as a failed run, because the gateway restarting mid-generation
 * does not undo the generation.
 */

export type GatewayJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'timed_out';

export interface GatewayAsset {
  /** Always `/files/<name>`, without the wrapper prefix. See `assetUrl`. */
  url: string;
  revised_prompt?: string | null;
  /**
   * What this file is, where the provider says so.
   *
   * Gemini does and the others do not. It matters because a Gemini job returns
   * more than one file — `video` *and* `video_thumbnail`, and for music
   * `audio`, `video` and both thumbnails — so "the first asset" is not the
   * answer to "the clip". Which one comes first is a dict ordering inside a
   * third-party library, and storing a thumbnail as the video would look like
   * a successful run.
   */
  kind?: string | null;
}

/** The fields every async job on this gateway has. */
export interface GatewayJob {
  id: string;
  status: GatewayJobStatus;
  error?: string | null;
  /**
   * Which of the provider's accounts spent its quota on this.
   *
   * The pooled routes round-robin, so the caller cannot otherwise know — and
   * "which account did this cost" is the first question asked when a personal
   * account starts being challenged.
   */
  account?: string | null;
  /**
   * Where a queued job stands — Flow video only, and null once it leaves
   * `queued`. The gateway paces Flow itself now — one render per account at a
   * time, in batches of two with a short random pause between them and a ~10
   * minute rest after — so a job behind a busy roster waits in line, and that
   * is not a failure. See `maxQueueMs`.
   */
  queue_position?: number | null;
  /** ISO-8601 UTC. An estimate that moves as the queue does. */
  estimated_start_at?: string | null;
  /** "its turn", "an account to finish rendering", "a short pause between videos", "the account's rest between batches", or "no usable … account". */
  waiting_for?: string | null;
  /** Flow video: when the prompt was submitted to Flow (ISO-8601 UTC); null while the account's browser starts. */
  submitted_at?: string | null;
}

/**
 * A Flow job the gateway calls `running` while its account's browser is still
 * starting — on nova that took 5 m 10 s cold, the whole render budget, and the
 * lab gave up on a render Flow had not yet been shown (2026-10-17). A gateway
 * that reports `submitted_at` says when the prompt went in; one that predates
 * the field is timed from `running`, as before.
 */
export function stillStarting(job: GatewayJob): boolean {
  return job.status === 'running' && 'submitted_at' in job && job.submitted_at == null;
}

/** When the prompt went in, as epoch ms — never later than now, so a skewed clock cannot extend the budget. */
export function submittedAtOf(job: GatewayJob): number | null {
  const at = typeof job.submitted_at === 'string' ? Date.parse(job.submitted_at) : Number.NaN;
  return Number.isFinite(at) ? Math.min(at, Date.now()) : null;
}

export interface GatewayVideoJob extends GatewayJob {
  prompt?: string;
  text?: string | null;
  assets?: GatewayAsset[];
  /** Gemini nests its assets one level down, unlike Flow and Qwen. */
  result?: { text?: string; assets?: { kind: string; url: string }[] } | null;
}

/**
 * Gemini's deep research job.
 *
 * `title` and `eta` are filled as soon as Gemini has drafted the research
 * *plan*, well before `report` exists — so a node can say what is being written
 * while it is being written. The report itself is markdown.
 *
 * These jobs live in the gateway's memory and are lost if it restarts, which is
 * why a status read that fails is retried but a `404` eventually becomes the
 * deadline's problem rather than being reported as a failed report.
 */
export interface GatewayResearchJob extends GatewayJob {
  title?: string | null;
  eta?: string | null;
  report?: string | null;
  sources?: { id?: string | number | null; title?: string | null; url?: string | null }[];
}

/**
 * How often the gateway's job is asked about.
 *
 * The guide says "poll every 10-30s, never in a tight loop", so ten seconds
 * against a generation measured in minutes: often enough that the node's
 * status line tracks reality, rare enough that a gateway on a laptop is not
 * answering a request a second for half an hour. Jittered by ±30% so several
 * runs polling the same gateway do not land on the same beat. Overridable
 * because a gateway on loopback can afford to be asked more often, and because
 * a test should not spend ten real seconds proving the loop polls twice.
 */
export function pollIntervalMs(): number {
  const configured = Number(process.env['APIWRAPPER_POLL_INTERVAL_MS']);
  const base = Number.isFinite(configured) && configured > 0 ? configured : 10_000;
  const jitter = 0.7 + Math.random() * 0.6;
  return Math.max(1, Math.round(base * jitter));
}

/** Reported progress per phase, leaving room for the download that follows. */
/** Flow's reCAPTCHA scoring the account: "We noticed some unusual activity" / PUBLIC_ERROR_UNUSUAL_ACTIVITY. */
export function isAccountFlag(error: string | null | undefined): boolean {
  return /unusual activity|public_error_unusual_activity/i.test(error ?? '');
}

/** The account's balance cannot pay for the render — "out of credits". Refills with Flow's daily reset. */
export function isOutOfCredits(error: string | null | undefined): boolean {
  return /out of credits/i.test(error ?? '');
}

const PHASE_PERCENT: Record<GatewayJobStatus, number> = {
  queued: 10,
  running: 30,
  completed: 80,
  failed: 100,
  timed_out: 100,
};

export interface PollOptions {
  wrapper: WrapperPrefix;
  jobId: string;
  /**
   * How long the job may take. With `maxQueueMs` this is the *render* budget,
   * counted from when the job is first seen out of `queued`; without it, from
   * the start of the wait, whatever the status.
   */
  timeoutMs: number;
  /**
   * How long the job may stand in the gateway's queue before it starts.
   *
   * Set for a route the gateway paces (Flow video): a job behind other
   * renders and an account's rest between batches can legitimately sit
   * `queued` for longer than a render takes, and a deadline counted from the
   * submit failed it as "did not finish" while it was only in line. Unset, queue time counts against `timeoutMs` as before.
   */
  maxQueueMs?: number;
  /**
   * Flow video: withdraw a job queued behind a pinned account that cannot
   * start for a long while — its daily cap, a long rest — when another
   * account could start it now, and fail transiently so the next attempt
   * pins that one. See `stalePinOf`.
   */
  movesStalePins?: boolean;
  /**
   * A render still `running` past `timeoutMs` is stuck, not slow: withdraw it
   * and let the next attempt submit afresh on another account, instead of
   * resuming the same job (operator, 2026-10-17 — Flow lands in ~3 minutes,
   * and a resumed stuck render failed every retry the same way).
   */
  abandonsStuckRenders?: boolean;
  /** What the node calls this, for the progress line. */
  label: string;
  /**
   * What to tell the operator when the job ends `failed` or `timed_out`.
   *
   * The default speaks about quota and browser sessions, which is right for a
   * generation. A deep research report that ran out of time has a different
   * fix — a longer budget — and the node that knows the field's name is the
   * only place that can say so.
   */
  failureRemediation?: string;
}

export interface GatewayPollOptions extends PollOptions {
  /**
   * The collection the job lives in, after the wrapper prefix and before the
   * id — `/v1/video`, `/v1/music`, `/v1/research`.
   */
  path: string;
  /** Extra detail for the progress line, read from the job as it changes. */
  describe?: (job: GatewayJob) => string | null;
}

export interface SubmitOptions {
  wrapper: WrapperPrefix;
  /** The collection, `/v1/video` or `/v1/research` — the POST target and the poll prefix. */
  path: string;
  body: Record<string, unknown>;
  label: string;
  /** Runs only before a real submission — Flow's pacing, say. A resume owes nothing. */
  beforeSubmit?: () => Promise<void>;
  timeoutMs?: number;
}

export interface Submitted {
  jobId: string;
  account: string | null;
  /** True when this attempt found the job an earlier attempt had already submitted. */
  resumed: boolean;
  /** The POST's round trip; null on a resume, which made none. */
  submitMs: number | null;
}

/** What `submitOrResume` writes to `ctx.checkpoint`, and what it reads back. */
interface SubmissionCheckpoint {
  wrapper: string;
  path: string;
  gatewayJobId: string;
  account: string | null;
  submittedAt: string;
  /** Accounts this job has already failed on — see `avoidedAccountsOf`. */
  avoidAccounts?: string[];
}

function submissionOf(previous: Readonly<Record<string, unknown>> | null): SubmissionCheckpoint | null {
  if (!previous || typeof previous['gatewayJobId'] !== 'string') return null;
  return previous as unknown as SubmissionCheckpoint;
}

/**
 * The accounts an earlier attempt of this job failed on.
 *
 * A pooled route round-robins, so a retry after "account X timed out" has a
 * one-in-N chance of landing on X again — and X is usually the account Google
 * has just flagged, which is exactly why the render died. The list survives
 * in the checkpoint after the job id is cleared, and the next submission pins
 * an account that is not on it.
 */
export function avoidedAccountsOf(previous: Readonly<Record<string, unknown>> | null): string[] {
  const raw = previous?.['avoidAccounts'];
  return Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : [];
}

/**
 * The part of a gateway node's checkpoint that belongs to the node, not to
 * the submission.
 *
 * `ctx.checkpoint.save` replaces the whole record, and the submission
 * bookkeeping here rewrites it on every submit and clears it on every
 * verdict. A node that needs something to outlive an attempt — the prompt
 * rewrite a content refusal earned, say — keeps it under this key, and every
 * write in this file carries it forward.
 */
export const NODE_STATE_KEY = 'nodeState';

export function nodeStateOf(previous: Readonly<Record<string, unknown>> | null): Record<string, unknown> | null {
  const raw = previous?.[NODE_STATE_KEY];
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

/** Saves the node's own state, dropping any submission bookkeeping. `null` removes it. */
export async function saveNodeState(ctx: ToolContext, state: Record<string, unknown> | null): Promise<void> {
  if (state === null) await ctx.checkpoint.clear();
  else await ctx.checkpoint.save({ [NODE_STATE_KEY]: state });
}

function carriedState(ctx: ToolContext): Record<string, unknown> {
  const state = nodeStateOf(ctx.checkpoint.previous);
  return state ? { [NODE_STATE_KEY]: state } : {};
}

/** Forgets the submission, keeping the node's own state. */
async function clearSubmission(ctx: ToolContext): Promise<void> {
  const carried = carriedState(ctx);
  if (Object.keys(carried).length > 0) await ctx.checkpoint.save(carried);
  else await ctx.checkpoint.clear();
}

/**
 * Whether a failed generation is the *prompt's* fault — the same on every
 * account — rather than the account's. The agent answering in words, or a
 * still where a clip was asked for, will do the same thing anywhere.
 */
export function failsOnEveryAccount(error: string | null | undefined): boolean {
  return /agent replied|produced (an? )?(image|video|still) rather than|rather than (an? )?(video|image)/i.test(error ?? '');
}

/**
 * Submits an async job — or picks up the one this job already submitted.
 *
 * The incident this exists for: a Flow render was submitted and running on
 * the gateway, the worker died, and the retry — knowing nothing of the job
 * id, which had lived in a local variable — paced, resubmitted into a gateway
 * that happened to be restarting, and failed the run. Even with the gateway
 * up it would have paid for a second render while the first sat finished.
 *
 * So the id is saved to `ctx.checkpoint` the moment the gateway issues it,
 * durably, before this returns. The next attempt of the same job — a
 * transient retry, an orphan sweep, the operator's "Retry failed nodes" —
 * finds it, skips the submission (and `beforeSubmit`, so no pacing is owed
 * for a request that is not being made) and goes straight to polling; the
 * poll loop then either collects the result or, on a 404 from a gateway that
 * has since restarted, clears the checkpoint and fails transiently so the
 * attempt after it submits fresh (docs/adr/0023).
 *
 * Matched on wrapper *and* path, so an id saved for another route is ignored
 * rather than polled on the wrong collection.
 */
export async function submitOrResume<T extends GatewayJob>(
  ctx: ToolContext,
  gateway: Gateway,
  options: SubmitOptions,
): Promise<Submitted> {
  const earlier = submissionOf(ctx.checkpoint.previous);
  if (earlier && earlier.wrapper === options.wrapper && earlier.path === options.path) {
    ctx.logger.info(`${options.label}: resuming gateway job ${earlier.gatewayJobId} from an earlier attempt`, {
      account: earlier.account,
      submittedAt: earlier.submittedAt,
    });
    await ctx.reportProgress(
      15,
      `${options.label}: resuming gateway job ${earlier.gatewayJobId} submitted by an earlier attempt — checking whether it finished`,
    );
    return { jobId: earlier.gatewayJobId, account: earlier.account, resumed: true, submitMs: null };
  }

  // Pin away from an account an earlier attempt of this job failed on.
  const avoid = avoidedAccountsOf(ctx.checkpoint.previous);
  let body = options.body;
  if (avoid.length > 0 && body['account'] == null) {
    body = { ...body, account: await accountAvoiding(ctx, gateway, options, avoid) };
  }

  await options.beforeSubmit?.();
  await ctx.reportProgress(10, `Submitting to ${options.wrapper}`);
  const submit = (chosen: Record<string, unknown>) =>
    gatewayRequest<T>(ctx, gateway, {
      wrapper: options.wrapper,
      path: options.path,
      body: chosen,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  let submitted: Awaited<ReturnType<typeof submit>>;
  try {
    submitted = await submit(body);
  } catch (cause) {
    // The gateway's own unpinned choice was a signed-out account. That is one
    // account, not every account: nova had fifteen expired profiles beside
    // four live ones, and the gateway's default pick parked every video run
    // on "every account is signed out" before a roster was ever read. Pin a
    // live account and submit once more; only with none left is it the
    // outage the code says it is.
    if (errorCodeOf(cause) !== FailureCode.SIGNED_OUT || body['account'] != null) throw cause;
    const live = await accountAvoiding(ctx, gateway, options, avoid).catch(() => undefined);
    if (!live) throw cause;
    ctx.logger.warn(`${options.label}: the gateway's own choice of ${options.wrapper} account is signed out; pinning ${live} instead`);
    body = { ...body, account: live };
    submitted = await submit(body);
  }
  if (!submitted.data?.id) {
    throw new ToolPermanentError(
      `The ${options.wrapper} gateway accepted the request but returned no job id.`,
      undefined,
      { remediation: 'The gateway build may have changed this route. Open its /docs and compare with the committed OpenAPI copy.' },
    );
  }
  const jobId = submitted.data.id;
  const checkpoint: SubmissionCheckpoint = {
    wrapper: options.wrapper,
    path: options.path,
    gatewayJobId: jobId,
    account: submitted.account,
    submittedAt: new Date().toISOString(),
    ...(avoid.length > 0 ? { avoidAccounts: avoid } : {}),
  };
  // Before anything else can happen to this attempt. The quota is spent from
  // this moment, and this row is the only way a later attempt can know it.
  await ctx.checkpoint.save({ ...checkpoint, ...carriedState(ctx) });
  ctx.logger.info(`${options.label}: gateway job ${jobId} submitted`, {
    account: submitted.account,
    status: submitted.data.status,
  });
  return { jobId, account: submitted.account, resumed: false, submitMs: submitted.durationMs };
}

/**
 * A usable account not on the avoid list, read from the roster; permanent
 * when the roster is known and every account on it has already failed this
 * job. A roster that cannot be read (Qwen has none) leaves the choice to the
 * gateway, which is no worse than the attempt before.
 */
async function accountAvoiding(
  ctx: ToolContext,
  gateway: Gateway,
  options: SubmitOptions,
  avoid: string[],
): Promise<string | undefined> {
  let roster: string[];
  try {
    roster = (await readRoster(ctx, gateway, options.wrapper))
      .filter((account) => account.ready && !account.cooling && account.id)
      .map((account) => account.id);
  } catch (cause) {
    ctx.logger.warn(`${options.label}: could not read the ${options.wrapper} roster to pick another account (${(cause as Error).message}); leaving the choice to the gateway`);
    return undefined;
  }
  const candidate = roster.find((id) => !avoid.includes(id));
  if (candidate) {
    ctx.logger.info(`${options.label}: pinning account ${candidate} — this job already failed on ${avoid.join(', ')}`);
    return candidate;
  }
  if (roster.length > 0) {
    throw new ToolPermanentError(
      `${options.label} failed on every usable ${options.wrapper} account (${avoid.join(', ')}).`,
      undefined,
      { remediation: 'Every account the gateway can use has refused this job. Check the provider is not challenging the profiles, and that the prompt is one it will render.' },
    );
  }
  return undefined;
}

/** Video, the original case: `GET /<wrapper>/v1/video/{id}`. */
export function pollVideoJob(
  ctx: ToolContext,
  gateway: Gateway,
  options: PollOptions,
): Promise<GatewayVideoJob> {
  return pollGatewayJob<GatewayVideoJob>(ctx, gateway, { ...options, path: '/v1/video' });
}

/**
 * The poll loop, for any of the gateway's async collections.
 *
 * Generic over the job body because the loop only ever reads `status` and
 * `error`; what a finished job carries — assets, a markdown report — is the
 * caller's business and is returned untouched.
 */
export async function pollGatewayJob<T extends GatewayJob>(
  ctx: ToolContext,
  gateway: Gateway,
  options: GatewayPollOptions,
): Promise<T> {
  const startedAt = Date.now();
  const queueAware = options.maxQueueMs !== undefined;
  // When the render clock starts: at once for a route with no queue, at the
  // first sight of the job out of `queued` for one that has one.
  let renderSince: number | null = queueAware ? null : startedAt;
  let lastStatus: GatewayJobStatus | null = null;
  let lastDetail: string | null = null;
  let lastQueued: GatewayJob | null = null;
  let polls = 0;
  let unreadable = 0;
  let nextPinCheck = 0;
  let lastAccount: string | null = null;

  for (;;) {
    // Cancellation is checked before anything else, so a cancelled job stops
    // waiting immediately rather than after one more poll interval.
    if (ctx.signal.aborted) {
      throw new ToolCancelledError(`${options.label} was cancelled while the gateway was working.`);
    }

    if (renderSince !== null && Date.now() > renderSince + options.timeoutMs && options.abandonsStuckRenders) {
      // Best effort: an older gateway, or a running render, may refuse the
      // DELETE; the job is then left to finish for nobody.
      await gatewayRequest(ctx, gateway, {
        wrapper: options.wrapper,
        path: `${options.path}/${options.jobId}`,
        method: 'DELETE',
        timeoutMs: POLL_TIMEOUT_MS,
        media: false,
      }).catch((cause: unknown) =>
        ctx.logger.warn(`${options.label}: could not withdraw gateway job ${options.jobId} (${(cause as Error).message})`),
      );
      // Saving without the job id is what makes the next attempt submit
      // rather than resume; the account it stuck on goes on the avoid list.
      const avoid = avoidedAccountsOf(ctx.checkpoint.previous);
      const avoidNext = lastAccount && !avoid.includes(lastAccount) ? [...avoid, lastAccount] : avoid;
      await ctx.checkpoint.save({ ...(avoidNext.length > 0 ? { avoidAccounts: avoidNext } : {}), ...carriedState(ctx) });
      throw new ToolTransientError(
        `${options.label} was still rendering after ${Math.round(options.timeoutMs / 60_000)} minutes (gateway job ${options.jobId}${lastAccount ? ` on ${lastAccount}` : ''}) — treated as stuck.`,
        undefined,
        {
          retryAfterMs: 5_000,
          remediation: 'The next attempt submits a fresh render on another account rather than waiting on this one.',
        },
      );
    }

    if (renderSince !== null && Date.now() > renderSince + options.timeoutMs) {
      // The lab's own clock ran out while the gateway still called the job
      // `running`. That is this side giving up, not a verdict: the render is
      // alive, it is paid for, and the checkpoint holds its id — so the next
      // attempt resumes exactly this job rather than submitting another. A
      // slow-but-alive render used to die here on the 25-minute Flow
      // deadline (ADR 0023, amended). Only the gateway's own `failed` or
      // `timed_out`, or a 404, ends a render.
      throw new ToolTransientError(
        `${options.label} has not finished within ${Math.round(options.timeoutMs / 60_000)} minutes and is still rendering on the gateway (gateway job ${options.jobId}).`,
        undefined,
        {
          retryAfterMs: 60_000,
          remediation:
            'Nothing was lost: the next attempt polls the same gateway job rather than submitting another, so the account is never asked for two at once.',
        },
      );
    }

    if (renderSince === null && Date.now() > startedAt + options.maxQueueMs!) {
      // Kept, not cleared: the job is still in line on the gateway, and the
      // operator's retry should pick up that place rather than queue again.
      const standing = lastQueued ? queueDetail(lastQueued) : null;
      // Still only in line: nothing has been spent, and the place in the
      // queue is the thing worth keeping. Transient for the same reason as
      // the render deadline above.
      throw new ToolTransientError(
        `${options.label} is still waiting to start after ${Math.round(options.maxQueueMs! / 60_000)} minutes in the gateway's queue (gateway job ${options.jobId}${standing ? `; ${standing}` : ''}).`,
        undefined,
        {
          retryAfterMs: 120_000,
          remediation:
            "Every Flow account is rendering, resting between batches, or unusable. Check GET /flow/v1/limits; the next attempt resumes the same queued job rather than submitting another.",
        },
      );
    }

    let job: T | null = null;
    try {
      polls += 1;
      const response = await gatewayRequest<T>(ctx, gateway, {
        wrapper: options.wrapper,
        path: `${options.path}/${options.jobId}`,
        timeoutMs: POLL_TIMEOUT_MS,
        media: false,
      });
      job = response.data;
      if (job.account) lastAccount = job.account;
      unreadable = 0;
    } catch (cause) {
      if (cause instanceof ToolCancelledError) throw cause;
      const failure = gatewayFailureOf(cause);

      // The job is gone. "Jobs live in the gateway's memory. A gateway restart
      // loses every job ... treat a 404 on a known id as lost." (§A4). Nothing
      // can be recovered by waiting, and the generation it was running is
      // lost with it — so this is a transient failure of the *submission*,
      // bounded by the tool's own two attempts to exactly one resubmission.
      if (failure?.status === 404) {
        // Nothing to resume any more: the next attempt must submit fresh, and
        // would otherwise find this id in the checkpoint and poll it again.
        await clearSubmission(ctx);
        throw new ToolTransientError(
          `${options.label}: the gateway no longer knows job ${options.jobId} — it restarted, and the job was lost with it.`,
          cause,
          {
            retryAfterMs: 15_000,
            remediation:
              'The gateway keeps async jobs in memory. The run is resubmitted once; if the gateway keeps restarting, look at its own log.',
          },
        );
      }

      // A permanent answer about the *request* — the key no longer matches,
      // every account signed out — will not change by asking again.
      if (cause instanceof ToolPermanentError) throw cause;

      // Anything else is about this read, not the run: a 503 while the gateway
      // reloads a session, a network blip. The generation is still going on the
      // provider's side, and the deadline above is what ends the wait.
      unreadable += 1;
      ctx.logger.warn(
        `Could not read gateway job ${options.jobId} (${unreadable} in a row): ${(cause as Error).message}`,
      );
      if (unreadable === 3) {
        await ctx.reportProgress(
          lastStatus ? (PHASE_PERCENT[lastStatus] ?? 30) : 10,
          `${options.label}: the gateway is not answering status reads — still waiting (${elapsed(startedAt)})`,
        );
      }
    }

    if (job && options.movesStalePins && job.status === 'queued' && job.account && Date.now() >= nextPinCheck) {
      nextPinCheck = Date.now() + PIN_CHECK_MS;
      const better = await stalePinOf(ctx, gateway, job.account).catch(() => null);
      if (better) {
        // Withdrawn first, so the entry does not render hours from now on the
        // capped account for nobody. Best effort: an older gateway has no
        // DELETE, and the job then stays in its line unwatched.
        await gatewayRequest(ctx, gateway, {
          wrapper: options.wrapper,
          path: `${options.path}/${options.jobId}`,
          method: 'DELETE',
          timeoutMs: POLL_TIMEOUT_MS,
          media: false,
        }).catch((cause: unknown) =>
          ctx.logger.warn(`${options.label}: could not withdraw gateway job ${options.jobId} (${(cause as Error).message})`),
        );
        const avoid = avoidedAccountsOf(ctx.checkpoint.previous);
        await ctx.checkpoint.save({ avoidAccounts: avoid.includes(job.account) ? avoid : [...avoid, job.account], ...carriedState(ctx) });
        throw new ToolTransientError(
          `${options.label}: gateway job ${options.jobId} was pinned to ${job.account}, which cannot start before ${better.pinnedFreeAt} — moved to an account that can start now (${better.account}).`,
          undefined,
          {
            retryAfterMs: 5_000,
            remediation: 'Nothing had rendered. The next attempt submits again on another account.',
          },
        );
      }
    }

    if (job) {
      if (job.status === 'queued') lastQueued = job;
      else if (renderSince === null && !stillStarting(job)) renderSince = submittedAtOf(job) ?? Date.now();

      const detail =
        [job.status === 'queued' ? queueDetail(job) : null, options.describe?.(job) ?? null]
          .filter(Boolean)
          .join(' · ') || null;
      if (job.status !== lastStatus || detail !== lastDetail) {
        lastStatus = job.status;
        lastDetail = detail;
        const account = job.account ? ` on ${job.account}` : '';
        await ctx.reportProgress(
          PHASE_PERCENT[job.status] ?? 30,
          `${options.label}: ${job.status}${account}` +
            (detail ? ` — ${detail}` : '') +
            ` (${elapsed(startedAt)})`,
        );
      }

      if (job.status === 'completed') {
        ctx.logger.info(`${options.label}: gateway job ${options.jobId} completed`, {
          polls,
          elapsedMs: Date.now() - startedAt,
          ...(queueAware ? { queuedMs: (renderSince ?? Date.now()) - startedAt } : {}),
          account: job.account ?? null,
        });
        return job;
      }

      if (job.status === 'failed' || job.status === 'timed_out') {
        // The gateway has given its verdict on this id. A retry that this
        // failure is turned into (the "produced a still" resubmission) must
        // start again, not resume a job the gateway already declared dead.
        const avoid = avoidedAccountsOf(ctx.checkpoint.previous);
        await clearSubmission(ctx);
        // Queued jobs live in the gateway's memory, and one that was still in
        // line when it stopped is failed with this message. It never started,
        // so nothing was spent — the gateway's own instruction is to resubmit.
        if (job.status === 'failed' && /shut down before this job started/i.test(job.error ?? '')) {
          throw new ToolTransientError(
            `${options.label}: the gateway shut down while job ${options.jobId} was still queued — it never started.`,
            undefined,
            {
              retryAfterMs: 20_000,
              remediation:
                'Nothing was rendered or charged. It is submitted again; if the gateway keeps restarting, look at its own log.',
            },
          );
        }
        const verdict = `${options.label} ${job.status === 'timed_out' ? 'timed out on the gateway' : 'failed'}${job.account ? ` (account ${job.account})` : ''}: ${job.error ?? 'no reason given'}`;
        // The content filter read the prompt and the source image, not the
        // account: the same scene was refused on three accounts in a row
        // before this. Coded, so the node can rewrite the prompt once and the
        // operator is told.
        if (job.status === 'failed' && isContentRefusal(job.error)) {
          throw new ToolPermanentError(verdict, undefined, {
            code: FailureCode.CONTENT_REFUSED,
            remediation:
              "The provider's content filter refused this prompt or its input image, and it answers the same on every account. Rephrase the prompt — named styles, brands, real people, film lines and song lyrics are the usual trigger; for image-to-video the source frame itself may be what is refused.",
          });
        }
        // A generation that died on one account is tried on another before
        // the run is failed: the account Google has flagged renders nothing
        // and the gateway only learns that when the tile says "Failed" — a
        // timeout on a healthy account is rarer than a benched one. Only a
        // failure the prompt itself causes is the same everywhere.
        if (job.account && !failsOnEveryAccount(job.error)) {
          const avoidNext = avoid.includes(job.account) ? avoid : [...avoid, job.account];
          // No cap on how many accounts a scene walks (operator, 2026-10-31):
          // an account Flow refused is skipped and the next one tries at once.
          const flagged = isAccountFlag(job.error);
          await ctx.checkpoint.save({ avoidAccounts: avoidNext, ...carriedState(ctx) });
          throw new ToolTransientError(verdict, undefined, {
            ...(flagged ? { code: FailureCode.ACCOUNT_FLAGGED } : {}),
            retryAfterMs: 15_000,
            remediation: `It is submitted again on an account other than ${avoidNext.join(', ')}. ${options.failureRemediation ?? 'If every account fails, check the provider still has quota and its sessions are signed in.'}`,
          });
        }
        throw new ToolPermanentError(verdict, undefined, {
          remediation:
            options.failureRemediation ??
            'Check the provider still has quota and its session is signed in, then run the node again.',
        });
      }
    }

    // A queued job moves on the gateway's schedule, not ours, and the gateway
    // asks for 15-30 s between reads; it says roughly when it will start.
    await sleep(lastStatus === 'queued' ? pollIntervalMs() * 2 : pollIntervalMs(), ctx.signal);
  }
}

/** How often a queued, pinned job asks whether its account is still worth waiting for. */
const PIN_CHECK_MS = 5 * 60_000;
/** A pinned account further away than this, with another free now, is not worth waiting for. */
const STALE_PIN_MS = 20 * 60_000;

/**
 * Whether a job queued on `pinned` should move: the pinned account cannot
 * start for more than `STALE_PIN_MS` (or is no longer usable) while another
 * usable account can start now. Null to keep waiting.
 *
 * What this is for: a scene re-pinned to an account that then reached its
 * daily cap sat queued on the gateway for hours — every retry resumed the same
 * pinned submission from the checkpoint — while eleven accounts were idle, and
 * with one Flow lane every other channel waited behind it (nova, 2026-09-29).
 */
export async function stalePinOf(
  ctx: ToolContext,
  gateway: Gateway,
  pinned: string,
): Promise<{ account: string; pinnedFreeAt: string } | null> {
  const accounts = (await readFlowLimits(ctx, gateway)).accounts ?? [];
  const mine = accounts.find((account) => account.account === pinned);
  const freeAt = mine?.next_slot_at ? Date.parse(mine.next_slot_at) : Number.NaN;
  const stuck = !mine || mine.usable === false || (Number.isFinite(freeAt) && freeAt - Date.now() > STALE_PIN_MS);
  if (!stuck) return null;
  const now = accounts
    .filter((account) => account.account && account.account !== pinned && account.usable && (account.remaining ?? 0) > 0 && !account.next_slot_at)
    .sort((a, b) => (a.today ?? 0) - (b.today ?? 0))[0];
  if (!now?.account) return null;
  return { account: now.account, pinnedFreeAt: mine?.next_slot_at ?? 'never (unusable)' };
}

/** `#2, waiting for the account's rest between batches, starts ~14:05 UTC` — or null for a job with no queue fields. */
export function queueDetail(job: GatewayJob): string | null {
  const parts: string[] = [];
  if (typeof job.queue_position === 'number') parts.push(`#${job.queue_position}`);
  if (job.waiting_for) parts.push(`waiting for ${job.waiting_for}`);
  const start = job.estimated_start_at ? new Date(job.estimated_start_at) : null;
  if (start && !Number.isNaN(start.getTime())) {
    parts.push(`starts ~${start.toISOString().slice(11, 16)} UTC`);
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

function elapsed(since: number): string {
  const seconds = Math.round((Date.now() - since) / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
}

/** The assets a finished job produced, from wherever that provider puts them. */
export function assetsOf(job: GatewayVideoJob): GatewayAsset[] {
  if (job.assets && job.assets.length > 0) return job.assets;
  const nested = job.result?.assets ?? [];
  return nested.map((asset) => ({ url: asset.url, kind: asset.kind ?? null }));
}

/**
 * The one asset a node actually wants, named rather than assumed.
 *
 * Flow and Qwen return exactly the clip, so the first asset is the answer.
 * Gemini returns the clip *and* its thumbnail under one `result.assets`, and
 * a job with `download_type: "both"` returns four files. Preferring the
 * declared kind — and never a `*_thumbnail` — is what stops a 12 KB poster
 * frame being stored and reported as the generated video.
 *
 * Falls back to the first asset that is not a thumbnail, because only Gemini
 * declares a kind at all.
 */
export function pickAsset(assets: readonly GatewayAsset[], kind: string): GatewayAsset | undefined {
  const substantive = assets.filter((asset) => !(asset.kind ?? '').endsWith('_thumbnail'));
  return substantive.find((asset) => asset.kind === kind) ?? substantive[0] ?? assets[0];
}

/**
 * Rejects on abort rather than resolving late.
 *
 * A timer that fires after the job is dead would push the loop through one more
 * iteration, one more request and one more log line for a run nobody is
 * watching.
 */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new ToolCancelledError('Cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new ToolCancelledError('Cancelled'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
