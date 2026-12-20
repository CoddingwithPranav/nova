import type { GenerationSettings, GrowthSettings, IdeasSettings, PlacesSettings, PublishingSettings } from '@homelab/shared';
import type { Readable } from 'node:stream';
import type { z } from 'zod';
import type { ToolResult } from '@homelab/shared';
import type { ToolHealth, ToolSocialConfig } from '@homelab/shared';
import type { Logger } from './logger.js';
import { HttpNetworkError, type HttpClient } from './http.js';
import type {
  OpenedArtifact,
  StorageAdapter,
  StoredArtifact,
  WriteArtifactOptions,
} from './storage.js';
import { ArtifactTooLargeError } from './stream-limit.js';
import type { ToolSandbox } from './sandbox.js';

/**
 * Everything a tool is handed while it runs. Progress reporting, cancellation
 * and artifact storage are provided by the worker, so a tool never talks to
 * BullMQ, the database, or the filesystem directly.
 */
export interface ToolContext {
  jobId: string;
  logger: Logger;
  storage: StorageAdapter;
  /**
   * The only HTTP client a tool should use for a URL it did not hard-code.
   *
   * Every request through it is checked against the SSRF policy at connect
   * time, capped in size, bounded in redirects and given a timeout. A tool that
   * reaches for global `fetch` instead opts out of all of that
   * (docs/http-safety.md).
   */
  http: HttpClient;
  /**
   * Aborted when the job is cancelled *or* when its timeout elapses.
   * Long-running tools must honour it — a tool that ignores it holds its
   * resource reservation until the worker gives up on it.
   */
  signal: AbortSignal;
  /** Set when this run is one node of a workflow; null for a manual run. */
  workflowRunId: string | null;
  nodeId: string | null;
  /** The credential vault, scoped to this job. */
  credentials: CredentialAccess;
  /**
   * The credential the scheduler assigned from this tool's worker pool, or
   * null when the tool declares no pool.
   *
   * A pooled tool should prefer its own `credentialId` input when the operator
   * pinned one, and fall back to this. That is what lets a node say "any
   * Kaggle account" and still be handed a specific, exclusively-held one —
   * chosen atomically with the reservation, so two jobs can never be given the
   * same account and push over each other's notebook (docs/adr/0018).
   */
  assignedCredentialId: string | null;
  /**
   * A small value this job remembers across its own attempts.
   *
   * For anything that hands work to another system and then waits — a
   * gateway render, a Kaggle kernel — the id that system issued is the one
   * thing a retry needs and the one thing a retry never had: it lived in a
   * local variable of the attempt that crashed. Saved here, the next attempt
   * (a transient retry, an orphan sweep after a worker died, or the
   * operator's "Retry failed nodes") asks whether the work finished instead
   * of paying for it again (docs/adr/0023).
   *
   * `save` is durable before it resolves. It is cleared when the job
   * completes, and kept when it fails — a render that outlived the poll
   * deadline is still a render.
   */
  checkpoint: JobCheckpoint;
  /**
   * What this tool remembers across runs, not just across attempts — a
   * running series' earlier episodes, so the next one continues the story.
   * Entries are appended under a scope the tool names; see `ToolMemory`.
   */
  memory: ToolMemory;
  /**
   * The lab's own results, read-only: what it published and how each post
   * did (docs/adr/0031). A tool that learns from the channel's history reads
   * this the way a series reads `memory` — through the worker, never a
   * database of its own.
   */
  performance: ToolPerformance;
  /**
   * The operator's saved places (Settings → Places), read-only.
   *
   * Optional so a test context need not build one: a tool without it behaves
   * as if no place were saved. The lab runs on a server, so "where the
   * operator is" can only come from here or from a browser that was asked.
   */
  settings?: ToolSettings;
  /**
   * The Ideas studio's queue, for an automated topic: take the next unused
   * idea (docs/ideas-studio.md, Automation). Optional so a test context need
   * not build one; `ideas.next` fails plainly without it.
   */
  ideas?: ToolIdeas;
  /**
   * A container to run code in — the coding-agent nodes' workspace
   * (`sandbox.ts`). Absent where the sandboxer is not running.
   */
  sandbox?: ToolSandbox;
  reportProgress(percent: number, message?: string): Promise<void>;
  /**
   * Stores a file and returns its stable id.
   *
   * A `Readable` is written straight through to the object store without being
   * buffered, so a tool that produces a large file — a screenshot, a rendered
   * PDF, a binary HTTP response — must pass the stream rather than collecting
   * it. `options.maxBytes` bounds a stream whose length is not known up front.
   */
  saveArtifact(data: Buffer | Readable, options: WriteArtifactOptions): Promise<StoredArtifact>;
  /**
   * Opens an artifact another node produced, by the id in its file reference.
   *
   * The counterpart to `saveArtifact`, and the reason a tool cannot simply use
   * `ctx.storage`: that is addressed by storage key, which is an internal
   * address a tool never sees. A file reference carries an artifact id, and
   * only the worker can turn one into the other.
   *
   * The body arrives as a stream, so an email attachment or a PDF page source
   * goes from the bucket to its destination without passing through the heap.
   */
  readArtifact(artifactId: string): Promise<OpenedArtifact>;
  /**
   * A URL the outside world can fetch this artifact from, for a while, with
   * no session — or null when this lab has no public address.
   *
   * For the provider that will only *fetch*: Instagram Login's Reels API
   * takes a `video_url` and has no upload of its own. Nothing here is
   * public, so the worker mints a signed, expiring link the API honours
   * without authentication (`packages/storage/src/share-link.ts`). Null on a
   * laptop with no `API_PUBLIC_URL`, which a tool should turn into a clear
   * error rather than a link the provider cannot reach.
   */
  shareArtifact(artifactId: string, options?: { ttlMs?: number }): Promise<string | null>;
}

export interface JobCheckpoint {
  /** What an earlier attempt of this same job saved, or null on a first attempt. */
  readonly previous: Readonly<Record<string, unknown>> | null;
  save(state: Record<string, unknown>): Promise<void>;
  clear(): Promise<void>;
}

/** One remembered entry, oldest first when read back. */
export interface MemoryEntry {
  value: Record<string, unknown>;
  createdAt: string;
}

/**
 * A small, durable log a tool keeps across runs (docs/adr/0029).
 *
 * Stored in Postgres by the worker, like everything that must outlive a run.
 * `recent` never returns what this run itself wrote, nor what a failed or
 * cancelled run wrote, since that episode never made it out. `append` replaces
 * this run's earlier entry in the same scope, so a node that runs twice in one
 * run (a retry, "regenerate") is remembered once.
 */
export interface ToolMemory {
  recent(scope: string, limit: number): Promise<MemoryEntry[]>;
  append(scope: string, value: Record<string, unknown>): Promise<void>;
}

/** One published post and how it did, as `ctx.performance.posts` reports it. */
export interface PostPerformance {
  postId: string;
  platform: string;
  externalId: string;
  url: string | null;
  title: string;
  caption: string;
  publishedAt: string;
  /** The account it went out on, by credential id and display name. */
  credentialId: string | null;
  accountLabel: string;
  workflowRunId: string | null;
  /**
   * The files the post was made from, by artifact id — the video that went
   * up and the thumbnail beside it — or null when the lab no longer has them.
   * Read-only like everything here: a tool that joins four published parts
   * into one film opens these through `readArtifact` (ADR 0036).
   */
  videoArtifactId: string | null;
  thumbnailArtifactId: string | null;
  /** Seconds, when the stats reader knew it. */
  lengthSeconds: number | null;
  /** The newest numbers. Null is "not reported", never zero. */
  latest: {
    views: number | null;
    likes: number | null;
    comments: number | null;
    shares: number | null;
    saves: number | null;
    reach: number | null;
    watchTimeSeconds: number | null;
    avgViewSeconds: number | null;
    followersGained: number | null;
    /** Thumbnail impressions, when the platform reports them. */
    impressions: number | null;
    /** Click-through rate on impressions, 0–1, when known. */
    ctr: number | null;
    /** Average percentage of the video watched, 0–1, when known. */
    averageViewPercent: number | null;
    /** Shorts feed viewed-rate (swiped-in vs. swiped-past), 0–1, when known. */
    shortsViewedRate: number | null;
  };
  /** Views at about 1, 24 and 72 hours after publishing — the nearest snapshot at or after each; null when none yet. */
  viewsAt: { h1: number | null; h24: number | null; h72: number | null };
  /** Views by hour of the week they happened (0–167, Studio's own numbering), when a deep read fetched it. Empty otherwise. */
  hourOfWeek: Array<{ hour: number; views: number | null }>;
  /** Views by where the viewer came from (e.g. "SHORTS", "SEARCH", "SUGGESTED"), when a deep read fetched it. Empty otherwise. */
  trafficSources: Array<{ source: string; views: number | null }>;
  /** What the idea node that made it recorded, when the post came from a run with one. */
  idea: {
    title: string | null;
    hook: string | null;
    theme: string | null;
    episode: number | null;
    /** What that episode set out to test (ADR 0031). */
    experiment: string | null;
    series: string | null;
    /** For a series told in arcs: which arc, which part of it, and the arc's name. Null otherwise. */
    arc: number | null;
    arcPosition: number | null;
    arcTitle: string | null;
  } | null;
}

export interface PerformanceQuery {
  /** Only posts whose run's idea node was in this series. */
  series?: string;
  platforms?: string[];
  credentialIds?: string[];
  /** How far back, in days. Default 30, at most 365. */
  sinceDays?: number;
  /** At most this many, newest first. Default 50, at most 200. */
  limit?: number;
}

/** Read-only access to the lab's publishing history (docs/adr/0031). */
/** What a tool may read of the lab's settings. */
export interface ToolSettings {
  places(): Promise<PlacesSettings>;
  /** Settings → Generation: how hard to lean on the Flow accounts. Optional — absent means the defaults. */
  generation?(): Promise<GenerationSettings>;
  /** The Ideas page's topics (`ideas.niches`) and the section's own defaults. Optional — absent means no topics are visible. */
  ideas?(): Promise<IdeasSettings>;
  /** The operator's channel growth goals (`growth.goals`). Optional — absent means no goal is visible. */
  growth?(): Promise<GrowthSettings>;
  /** Settings → Publishing: pacing defaults and per-account overrides. Optional — absent means no pacing is visible. Read-only like every other settings reader; a tool proposes a pacing change, it never writes one. */
  publishing?(): Promise<PublishingSettings>;
}

/** One channel/Page's own account-level trend, as `ctx.performance.account` reports it. */
export interface AccountPerformance {
  followersNow: number | null;
  /** Oldest first. */
  followersHistory: Array<{ at: string; count: number | null }>;
  /** False is a real reading (e.g. YouTube answering a non-Partner channel); null means never asked. */
  monetized: boolean | null;
  estimatedRevenueMicros: number | null;
}

export interface ToolPerformance {
  posts(query?: PerformanceQuery): Promise<PostPerformance[]>;
  /** A channel/Page's own follower trend and monetization reading over `sinceDays` (default 90, at most 365). */
  account(credentialId: string, sinceDays?: number): Promise<AccountPerformance>;
}

/** A history that holds nothing — for tests and for contexts with no database behind them. */
/** One idea an automation run took: it is `USED` from here on, and this run owns it. */
export interface ClaimedIdea {
  id: string;
  topicKey: string;
  /** The topic's name on the Ideas page — the key when the topic is gone. */
  topicLabel: string;
  title: string;
  hook: string;
  story: string;
  videoPrompt: string;
  /** The topic's format — `story` carries each scene on, `showcase` cuts between variations, `set` does so on one fixed set. `story` when the topic is gone. */
  format: 'story' | 'showcase' | 'set';
  /** The Flow model the topic renders with — its own, or the topic default. */
  videoModel: string;
  /** Whether the topic may name existing characters (`fan-art`). */
  originality: 'original' | 'fan-art';
  /** What the topic's titles and dialogue are written in. */
  language: string;
  /** The topic's recurring cast, word for word; empty when each video fixes its own. */
  cast: string;
  /** The style of the topic's generated soundtrack; empty for none. */
  musicBed: string;
  /** Each scene animated from a still drawn first. */
  stills: boolean;
  /** The narrator's voice; empty when the scenes speak for themselves. */
  narrator: string;
  /** `flow` renders the scenes; `particles` animates a still per scene locally. */
  visual: 'flow' | 'particles';
  /** The topic's particle look, when the scene writer's own pick is not one. */
  particles: string;
  /** The topic's standing brief — what every scene keeps and what may change. */
  direction: string;
}

export interface ToolIdeas {
  /**
   * The topic's oldest unused idea — new or saved, never an example — marked
   * `USED` for this run. The same job asking again gets the same idea back (a
   * retry must not burn a second one). Null when the topic has none left.
   */
  claimNext(topicKey: string): Promise<ClaimedIdea | null>;
}

export function noPerformance(posts: PostPerformance[] = []): ToolPerformance {
  return {
    posts: async () => posts,
    account: async () => ({ followersNow: null, followersHistory: [], monetized: null, estimatedRevenueMicros: null }),
  };
}

/** A memory that holds nothing — for tests and for contexts with no database behind them. */
export function noMemory(entries: MemoryEntry[] = []): ToolMemory {
  return { recent: async (_scope, limit) => entries.slice(-limit), append: async () => undefined };
}

/** A checkpoint that remembers nothing — for tests and for contexts with no job row behind them. */
export function noCheckpoint(previous: Record<string, unknown> | null = null): JobCheckpoint {
  return { previous, save: async () => undefined, clear: async () => undefined };
}

/**
 * How a tool exchanges a credential reference for the secret behind it.
 *
 * Resolved on demand rather than pre-injected into the tool's input, because
 * pre-injection would write the plaintext into `Job.input` — a persisted JSON
 * column that is rendered on the job detail page and included in exports. On
 * demand, the secret exists only in the worker's memory and only while the tool
 * is using it.
 */
export interface CredentialAccess {
  /**
   * @param ref  A `Credential` row id, taken from an input field declared with
   *             the `credential()` helper.
   * @param expectedType  Refuses a credential of another type, so a node
   *             pointed at the wrong entry cannot send an SMTP password to an
   *             AI provider.
   *
   * Throws `ToolPermanentError` when the credential is absent or mistyped —
   * retrying a credential that is not there can only fail identically.
   */
  get(ref: string, expectedType?: string): Promise<Readonly<Record<string, string>>>;
}

/** Appearance of the automation node derived from this tool. Never behaviour. */
export interface ToolNodeOptions {
  label?: string;
  /** lucide-react icon name; unknown names fall back to a generic glyph. */
  icon?: string;
  /**
   * The vendor this tool actually talks to, as a brand mark id the dashboard
   * knows — `gemini`, `kaggle`, `youtube`. Drawn from the same vocabulary
   * `CREDENTIAL_TYPES` uses, so a Kaggle credential and a Kaggle node wear the
   * same mark.
   *
   * Declared here rather than looked up in the dashboard by tool id, because a
   * table keyed by tool id would be a second place a tool is described and
   * ADR 0008 exists to prevent exactly that. A tool that fronts no vendor
   * declares nothing and keeps its lucide glyph.
   */
  brand?: string;
  /**
   * The input field whose *value* is a brand id, for a node that chooses its
   * vendor from a dropdown (`apiwrapper.image` runs on Gemini or ChatGPT or
   * Qwen depending on one enum). The node then wears whichever is configured.
   *
   * Only name a field whose value really decides the vendor. `ai.route` picks
   * its provider inside `execute` by tier and capability, so it has no such
   * field and declaring one would misreport what will run.
   */
  brandField?: string;
  /** Runnable, but kept out of the node palette. */
  hidden?: boolean;
}

/**
 * Marks a tool as one that *starts* a run rather than doing work inside one.
 *
 * A trigger is still an ordinary tool with an ordinary Job: it goes through
 * admission, the queue and the worker unchanged, its output feeds the binding
 * picker like any other node's, and `validateGraph` needs no new concept for
 * it. This declaration only changes two things — where the node may sit in a
 * graph, and that the orchestrator hands it the run's trigger payload.
 *
 * There is deliberately no trigger registry (ADR 0008): a trigger is registered
 * in `packages/tool-registry` beside every other tool.
 */
export interface ToolTriggerOptions {
  kind: 'WEBHOOK' | 'SCHEDULE' | 'MANUAL' | 'EVENT';
  /**
   * The input field the orchestrator writes `WorkflowRun.triggerPayload` into.
   *
   * It lands in `Job.input`, which means "what did the webhook actually send"
   * is answerable from the existing job detail page, and re-running that job
   * replays it. Putting the payload on `ToolContext` instead would have worked
   * and would have lost both of those for nothing.
   */
  payloadField: string;
  /** A trigger must be a graph root: nothing may run before it. */
  mustBeRoot?: boolean;
}

export interface ToolResourceOptions {
  cpuCores?: number;
  memoryMb?: number;
  gpu?: boolean;
  vramMb?: number;
  /**
   * Cap on simultaneous runs of this tool. Omit or 0 for no cap.
   *
   * For a tool whose bottleneck is a remote account rather than this machine.
   */
  concurrency?: number;
  /**
   * Draw one slot from a named pool of remote workers.
   *
   * The pool name is a credential type. Its capacity is the credentials of that
   * type with `poolSlots > 0`, so two Kaggle accounts means two concurrent
   * generations without the tool knowing anything about either. The scheduler
   * assigns one and the tool receives it as `ctx.assignedCredentialId`.
   *
   * Use this rather than `concurrency` whenever the limit is *per account*:
   * `concurrency: 1` caps the whole lab at one run however many accounts it
   * has.
   */
  pool?: string;
  /**
   * Which lane of that pool, for a credential that fronts several
   * independent capacities — an AI gateway runs Gemini and Flow work side by
   * side but only one Flow render at a time. The scheduler counts `pool:lane`
   * as its own pool, sized by the credential's `poolLanes` entry for it.
   *
   * A tool whose lane depends on its input (an image node with a provider
   * dropdown) sets `laneFor` on the definition instead.
   */
  lane?: string;
}

export interface ToolRetryOptions {
  attempts?: number;
  backoffMs?: number;
}

/**
 * The canonical tool definition — the single source of truth from which the
 * manual run form, the automation node, the API contract, the scheduler's
 * reservation, and the retry policy are all derived (docs/tool-contract.md).
 *
 * Everything below `execute` is optional and defaulted by
 * `resolveToolManifest`, so a tool written before these fields existed keeps
 * working unchanged.
 */
export interface ToolDefinition<
  TInput extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType = z.ZodType,
> {
  /** Stable identifier — referenced by Job rows and saved graphs, so never rename it. */
  id: string;
  name: string;
  version: string;
  description: string;
  category: string;
  inputSchema: TInput;
  outputSchema: TOutput;
  /** Drives the status indicator on the Tools page. Must never throw. */
  healthCheck(): Promise<ToolHealth>;
  /**
   * Returns either the output itself, or that output wrapped with execution
   * detail (`toolResult(...)`) — an HTTP status, a duration, a model name.
   *
   * The envelope is opt-in and the wrapped value is still checked against
   * `outputSchema`, so what downstream nodes bind to is unchanged either way
   * (docs/node-results.md).
   */
  execute(
    input: z.infer<TInput>,
    ctx: ToolContext,
  ): Promise<z.infer<TOutput> | ToolResult<z.infer<TOutput>>>;

  /** What the scheduler reserves before this tool may start. Default: nothing. */
  resources?: ToolResourceOptions;
  /** Hard wall-clock limit. The context signal aborts at it. Default 5 minutes. */
  timeoutMs?: number;
  /** Default: 3 attempts, 2s exponential base. */
  retry?: ToolRetryOptions;
  /**
   * Whether re-running with the same input is safe. Set `false` for anything
   * with an external side effect — upload, send, deploy, pay — and the worker
   * will not auto-retry it once `execute` has begun (§40).
   */
  idempotent?: boolean;
  node?: ToolNodeOptions;
  /** Present only on tools that start a run. See `ToolTriggerOptions`. */
  trigger?: ToolTriggerOptions;
  /**
   * This node parks the run and waits for a person.
   *
   * The orchestrator reads it and creates an `ApprovalRequest` instead of a
   * Job, so nothing is enqueued and no resource is reserved while it waits.
   * A tool declaring this still has an `execute`, which runs on approval to
   * shape the node's output — it just never runs *before* the decision.
   *
   * Declared on the tool rather than as a node kind, for the same reason a
   * trigger is (ADR 0013): a new kind would need its own palette entry, its own
   * validation, its own binding picker and its own run view.
   */
  approval?: boolean;
  /**
   * The pool lane for one particular input, when it is not fixed on the tool.
   *
   * Called by the scheduler with the job's validated input before admission.
   * Returning null means the pool's un-laned slots. Must be pure and cheap —
   * it runs on every scheduler tick for every waiting job of this tool.
   */
  laneFor?: (input: z.infer<TInput>) => string | null;
  /**
   * The tool's part in social publishing.
   *
   * `publish`: its output carries `published` (`publishedPostSchema`), which
   * the worker records as a `PublishedPost` when the job completes, and its
   * input is the run's deliverable. `stats`: its output carries `posts`
   * (`postStatsSchema[]`), recorded as metric snapshots. The tool itself never
   * touches the database — that is what keeps it a tool.
   */
  social?: ToolSocialConfig;
}

export type AnyTool = ToolDefinition<z.ZodType, z.ZodType>;

/** Helper that preserves the input/output generics at the definition site. */
export function defineTool<TInput extends z.ZodType, TOutput extends z.ZodType>(
  definition: ToolDefinition<TInput, TOutput>,
): ToolDefinition<TInput, TOutput> {
  return definition;
}

// ─── Errors ──────────────────────────────────────────────────────────────────

/** Thrown by a tool when the job was cancelled mid-run. */
export class ToolCancelledError extends Error {
  constructor(jobId: string) {
    super(`Job ${jobId} was cancelled`);
    this.name = 'ToolCancelledError';
  }
}

/** Thrown when input fails the tool's own schema. Surfaces as a 400, never retried. */
export class ToolInputError extends Error {
  constructor(
    message: string,
    readonly issues: unknown,
  ) {
    super(message);
    this.name = 'ToolInputError';
  }
}

/** Thrown when a tool exceeds its declared `timeoutMs`. */
export class ToolTimeoutError extends Error {
  constructor(jobId: string, timeoutMs: number) {
    super(`Job ${jobId} exceeded its ${timeoutMs}ms timeout`);
    this.name = 'ToolTimeoutError';
  }
}

/**
 * Why a job failed, when a tool can say more than "permanent" or "transient".
 *
 * Stored as `Job.errorCode` in place of the generic code, and read by the
 * worker: an outage-shaped code parks the job until the upstream is back
 * instead of spending its attempt budget (docs/adr/0028), and the
 * notifier routes a Discord alert on it.
 */
export const FailureCode = {
  /** The provider's content policy refused the prompt or its input. The same everywhere. */
  CONTENT_REFUSED: 'CONTENT_REFUSED',
  /** The upstream could not be reached, or had nothing to serve with — and nothing was submitted. */
  UPSTREAM_DOWN: 'UPSTREAM_DOWN',
  /** Every account on the upstream is signed out. Needs a person; recovers without a restart. */
  SIGNED_OUT: 'SIGNED_OUT',
  /** The upstream's quota or rate limit stopped the work for now. */
  RATE_LIMITED: 'RATE_LIMITED',
  /**
   * The provider flagged the account itself — Flow's "unusual activity", its
   * reCAPTCHA scoring the account. Not the prompt's fault and not an outage:
   * the account is benched for a day, and the operator is told once.
   */
  ACCOUNT_FLAGGED: 'ACCOUNT_FLAGGED',
} as const;
export type FailureCode = (typeof FailureCode)[keyof typeof FailureCode];

/**
 * The codes that park a job instead of failing it: the work was never shown
 * to be wrong, only the upstream was absent, and it comes back on its own.
 */
export function isOutageCode(code: string | null | undefined): boolean {
  return code === FailureCode.UPSTREAM_DOWN || code === FailureCode.SIGNED_OUT;
}

/**
 * A failure the tool knows is permanent — bad credentials, an unsupported
 * file, a 4xx from an upstream API. Retrying would only fail identically, so
 * the worker marks it FAILED immediately (§23).
 */
export class ToolPermanentError extends Error {
  /**
   * What the operator should actually do about it — "Add a Groq credential in
   * Settings → Integrations", "The URL resolves to a private address".
   *
   * Surfaced beside the message in the run view. A failure an operator cannot
   * act on is a failure they will ask about instead of fixing.
   */
  readonly remediation?: string;
  /** See `FailureCode`. */
  readonly code?: FailureCode;

  constructor(
    message: string,
    override readonly cause?: unknown,
    options: { remediation?: string; code?: FailureCode } = {},
  ) {
    super(message);
    this.name = 'ToolPermanentError';
    if (options.remediation) this.remediation = options.remediation;
    if (options.code) this.code = options.code;
  }
}

/**
 * A failure the tool knows is transient — a 503, a timeout, a busy GPU
 * service. Always retried within the tool's attempt budget.
 */
export class ToolTransientError extends Error {
  /** See `ToolPermanentError.remediation`. */
  readonly remediation?: string;
  /**
   * How long the upstream asked to be left alone, when it said.
   *
   * A `429` or `503` that carries `Retry-After` is a service naming its own
   * recovery time, and a fixed backoff that ignores it retries into the same
   * wall — or, for a rate limit, makes the limit worse. The worker waits the
   * longer of this and the tool's own backoff.
   */
  readonly retryAfterMs?: number;
  /** See `FailureCode`. */
  readonly code?: FailureCode;

  constructor(
    message: string,
    override readonly cause?: unknown,
    options: { remediation?: string; retryAfterMs?: number; code?: FailureCode } = {},
  ) {
    super(message);
    this.name = 'ToolTransientError';
    if (options.remediation) this.remediation = options.remediation;
    if (options.code) this.code = options.code;
    if (options.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs)) {
      this.retryAfterMs = Math.max(0, options.retryAfterMs);
    }
  }
}

/**
 * Whether a failure is worth another attempt.
 *
 * The default is to retry, because most failures at this boundary are network
 * blips; the exceptions are the cases where a retry is either pointless or
 * actively harmful, and each of those is named explicitly.
 */
export function isRetryable(error: unknown, options: { idempotent: boolean }): boolean {
  if (error instanceof ToolInputError) return false;
  if (error instanceof ToolPermanentError) return false;
  if (error instanceof ToolCancelledError) return false;
  if (error instanceof ToolTransientError) return true;
  // A file that was too big will be too big again. Retrying only re-transfers
  // the same bytes to hit the same ceiling.
  if (error instanceof ArtifactTooLargeError) return false;
  if (error instanceof ToolTimeoutError) return options.idempotent;
  // A request that never reached the socket published nothing, whatever the
  // tool does: a refused connect is as safe to retry as a transient error.
  // One whose response was lost may have posted already, and follows the
  // non-idempotent rule below.
  if (error instanceof HttpNetworkError && !error.sent) return true;
  // A non-idempotent tool may have completed its side effect before failing.
  return options.idempotent;
}


/**
 * A stable, machine-readable name for why a job failed.
 *
 * Stored beside the human message so a failure can be recognised — by the UI,
 * by a future alerting rule, by a support question — without matching on prose
 * that is free to change.
 */
export function errorCodeOf(error: unknown): string {
  if (error instanceof ToolInputError) return 'TOOL_INPUT_INVALID';
  if (error instanceof ToolCancelledError) return 'CANCELLED';
  if (error instanceof ToolTimeoutError) return 'TIMEOUT';
  if (error instanceof ArtifactTooLargeError) return 'ARTIFACT_TOO_LARGE';
  if (error instanceof ToolPermanentError) return error.code ?? 'PERMANENT';
  if (error instanceof ToolTransientError) return error.code ?? 'TRANSIENT';
  if (error instanceof HttpNetworkError) return 'TRANSIENT';
  return 'UNKNOWN';
}

/** The tool's own advice, when it offered any. */
export function remediationOf(error: unknown): string | null {
  if (error instanceof ToolPermanentError || error instanceof ToolTransientError) {
    return error.remediation ?? null;
  }
  return null;
}

/** How long the upstream asked to wait before a retry, when the tool relayed it. */
export function retryAfterOf(error: unknown): number | null {
  if (error instanceof ToolTransientError && error.retryAfterMs !== undefined) {
    return error.retryAfterMs;
  }
  if (error instanceof HttpNetworkError && error.retryAfterMs !== undefined) {
    return error.retryAfterMs;
  }
  return null;
}
