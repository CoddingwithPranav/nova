import { z } from 'zod';
import { bulkDeleteIdsSchema, olderThanDaysSchema, purgeLimitSchema } from './purge.js';
import { uploadKitSchema } from './upload-kit.js';

/**
 * The workflow graph is the portable, versioned description of an automation.
 *
 * One schema, three consumers: the editor writes it, the API validates it, and
 * the engine executes it. Because it is plain JSON with no references to
 * runtime objects, a workflow can be exported, diffed, and imported elsewhere
 * (see docs/workflow-schema.md).
 */

export const WORKFLOW_GRAPH_VERSION = 1;

/** A node input is either a fixed value or a reference to an upstream output. */
export const nodeInputBindingSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('literal'),
    value: z.unknown(),
  }),
  z.object({
    kind: z.literal('binding'),
    /** Node id of a strict ancestor. Validated by the engine, not here. */
    fromNode: z.string().min(1),
    /**
     * Dot path into that node's output, e.g. "location.name".
     *
     * Array indices are ordinary segments — `files.0.url` — and `*` fans out
     * across an array. The editor writes the canonical dot form; a hand-edited
     * `files[0].url` is normalised on read.
     */
    path: z.string().min(1),
    /**
     * Shape hash of the output this path was picked from, when it was picked
     * from a real run rather than typed.
     *
     * Only ever used to *warn*: if the upstream node starts returning a
     * different shape, the mapping is flagged in the editor instead of
     * silently resolving to undefined at the next run. It is not consulted at
     * execute time, and a mismatch never blocks a save — the structure may
     * have changed in a way that leaves this particular path perfectly valid.
     */
    sampleFingerprint: z.string().max(32).optional(),
  }),
  /**
   * An array assembled from several sources.
   *
   * A `binding` names exactly one upstream node, which is right for almost
   * every field and wrong for the handful that take a *list* of things
   * produced by different nodes. FFmpeg is the case that forced it: replacing
   * a soundtrack needs the video from one node and the audio from another, and
   * there is no single path that yields both.
   *
   * Deliberately not nested — a list holds literals and bindings, not other
   * lists. Nesting would make the resolver recursive and the editor a tree,
   * for a shape nothing here needs.
   */
  z.object({
    kind: z.literal('list'),
    items: z
      .array(
        z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('literal'), value: z.unknown() }),
          z.object({
            kind: z.literal('binding'),
            fromNode: z.string().min(1),
            path: z.string().min(1),
          }),
        ]),
      )
      .max(50),
  }),
]);
export type NodeInputBinding = z.infer<typeof nodeInputBindingSchema>;

export const workflowNodeSchema = z.object({
  id: z.string().min(1),
  /** Which registered tool this node runs. The node has no logic of its own. */
  toolId: z.string().min(1),
  label: z.string().max(120).optional(),
  position: z.object({ x: z.number(), y: z.number() }),
  /**
   * Hold the node's Job this long after its inputs are ready, before it is
   * admitted. An engine-level pause — the Job is written with `scheduledFor`
   * and holds no worker slot and no reservation while it waits (ADR 0016) —
   * so four publishers on one review can go out hours apart instead of in
   * the same second, which is what a platform's spam classifier sees first.
   */
  startDelayMinutes: z.number().int().min(0).max(1440).optional(),
  /** Keyed by the tool's input field name. Absent keys fall back to defaults. */
  inputs: z.record(z.string(), nodeInputBindingSchema).default({}),
});
export type WorkflowNode = z.infer<typeof workflowNodeSchema>;

export const workflowEdgeSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  target: z.string().min(1),
  /**
   * The values of the source's `decision` output this edge carries.
   *
   * Absent means unconditional, which is what every edge was before this
   * existed — so **every saved graph keeps working and the graph version does
   * not bump**. Present, the edge is live only when the source completed with
   * one of these values, and a node whose every inbound edge is dead is
   * SKIPPED rather than run.
   *
   * Deliberately **not an expression** (ADR 0007). It is a set-membership test
   * against one declared output field, which is what routing on an approval
   * needs and is checkable at save time: `validateGraph` refuses a value the
   * source's `outputSchema` cannot produce, so a typo is a red mark in the
   * editor rather than a branch that silently never fires.
   */
  when: z.array(z.string().min(1)).min(1).max(20).optional(),
});
export type WorkflowEdge = z.infer<typeof workflowEdgeSchema>;

export const workflowGraphSchema = z.object({
  version: z.literal(WORKFLOW_GRAPH_VERSION).default(WORKFLOW_GRAPH_VERSION),
  nodes: z.array(workflowNodeSchema).max(200),
  edges: z.array(workflowEdgeSchema).max(400),
});
export type WorkflowGraph = z.infer<typeof workflowGraphSchema>;

export const EMPTY_GRAPH: WorkflowGraph = {
  version: WORKFLOW_GRAPH_VERSION,
  nodes: [],
  edges: [],
};

// ─── Run states ──────────────────────────────────────────────────────────────

export const WORKFLOW_RUN_STATUSES = [
  'QUEUED',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export const workflowRunStatusSchema = z.enum(WORKFLOW_RUN_STATUSES);
export type WorkflowRunStatus = z.infer<typeof workflowRunStatusSchema>;

/**
 * Statuses a run can no longer move out of. Mirrors TERMINAL_JOB_STATUSES.
 *
 * `isTerminalRunStatus` below answers the same question for one value; this is
 * the tuple, which the purge filter needs in order to build an enum from it.
 */
export const TERMINAL_RUN_STATUSES = [
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const satisfies readonly WorkflowRunStatus[];

/**
 * Node states. A superset of JobStatus: PENDING is "not yet eligible" and
 * SKIPPED is "an upstream node failed, so this will never run".
 */
export const NODE_RUN_STATUSES = [
  'PENDING',
  'QUEUED',
  'RESERVED',
  'RUNNING',
  /**
   * WAITING is "a person has to decide before this run goes any further".
   *
   * It is the one node state that is neither running nor finished, and it
   * exists because an approval gate cannot be an ordinary tool: a job that
   * blocks for hours holds a worker slot and a resource reservation the whole
   * time, starving every other job that needs them. A waiting node holds
   * nothing (ADR 0016).
   */
  'WAITING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'SKIPPED',
] as const;
export const nodeRunStatusSchema = z.enum(NODE_RUN_STATUSES);
export type NodeRunStatus = z.infer<typeof nodeRunStatusSchema>;

export const TERMINAL_NODE_RUN_STATUSES = [
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'SKIPPED',
] as const satisfies readonly NodeRunStatus[];

/** A type guard, for the same reason `isTerminalStatus` is one. */
export function isTerminalRunStatus(status: WorkflowRunStatus): status is TerminalRunStatus {
  return (TERMINAL_RUN_STATUSES as readonly WorkflowRunStatus[]).includes(status);
}

export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number];

/**
 * How a run was started. Only MANUAL and API are wired; the rest exist so the
 * column and the UI do not need a migration when a trigger is added.
 */
export const WORKFLOW_TRIGGERS = ['MANUAL', 'API', 'WEBHOOK', 'SCHEDULE', 'EVENT'] as const;
export const workflowTriggerSchema = z.enum(WORKFLOW_TRIGGERS);
export type WorkflowTrigger = z.infer<typeof workflowTriggerSchema>;

// ─── API payloads ────────────────────────────────────────────────────────────

export const createWorkflowSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(1000).optional(),
  graph: workflowGraphSchema.optional(),
});
export type CreateWorkflowInput = z.infer<typeof createWorkflowSchema>;

export const updateWorkflowSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).nullable().optional(),
  /** Supplying a graph writes a new immutable version. */
  graph: workflowGraphSchema.optional(),
});
export type UpdateWorkflowInput = z.infer<typeof updateWorkflowSchema>;

export const runWorkflowSchema = z.object({
  trigger: workflowTriggerSchema.default('MANUAL'),
  /** Made available to nodes with no incoming binding. Reserved for triggers. */
  payload: z.unknown().optional(),
  priority: z.number().int().min(1).max(10).optional(),
  /**
   * Run this node **and everything it depends on** — "run up to here".
   *
   * Not "test a single node", which it used to power and which is a different
   * act: a test executes exactly one node and records nothing but a Job, while
   * this executes a branch of a saved version and records a WorkflowRun. See
   * `testNodeSchema` and ADR 0017.
   */
  onlyNodeId: z.string().min(1).optional(),
});
export type RunWorkflowInput = z.infer<typeof runWorkflowSchema>;

/**
 * Testing one node, on its own.
 *
 * Deliberately *not* a variant of `runWorkflowSchema`. Running a workflow and
 * testing a node are different acts: a run executes a saved version of a graph
 * and records history against it, while a test executes exactly one node from
 * whatever is on the canvas right now and records nothing but an ordinary Job.
 * Conflating them is what made "Test node" save the workflow, bump its
 * version, and execute every ancestor (ADR 0017).
 *
 * The node travels in the body so an unsaved — or unattached — node is
 * testable without a save, which is the whole point of the button.
 */
export const testNodeSchema = z.object({
  node: workflowNodeSchema,
  /**
   * Replaces the resolved input entirely, for trying a payload by hand.
   *
   * Absent means "use the node's own configuration", which is the normal case.
   */
  input: z.unknown().optional(),
  priority: z.number().int().min(1).max(10).optional(),
});
export type TestNodeInput = z.infer<typeof testNodeSchema>;

/** A binding a test could not fill in, reported rather than invented. */
export const unresolvedBindingSchema = z.object({
  field: z.string(),
  fromNode: z.string(),
  path: z.string(),
  reason: z.string(),
});
export type UnresolvedBinding = z.infer<typeof unresolvedBindingSchema>;

export const testNodeResultSchema = z.object({
  jobId: z.string(),
  toolId: z.string(),
  /**
   * Bindings left unset because the upstream node has no recorded output.
   *
   * They are reported, never fabricated: a test that invented plausible
   * upstream data would pass for reasons the real run will not reproduce.
   */
  unresolved: z.array(unresolvedBindingSchema),
});
export type TestNodeResult = z.infer<typeof testNodeResultSchema>;

/**
 * Deleting several automations in one request.
 *
 * A request rather than a loop in the browser: two hundred `DELETE`s fired
 * from a page is two hundred chances to be interrupted halfway, leaving the
 * operator with no idea which ones went. Capped at the same 200 as the
 * artifact equivalent.
 */
export const bulkDeleteWorkflowsSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(200),
});
export type BulkDeleteWorkflowsInput = z.infer<typeof bulkDeleteWorkflowsSchema>;

export const importWorkflowSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(1000).nullable().optional(),
  graph: workflowGraphSchema,
});
export type ImportWorkflowInput = z.infer<typeof importWorkflowSchema>;

// ─── DTOs ────────────────────────────────────────────────────────────────────

export const workflowDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  /** A graph Nova ran for one request and nobody has saved yet. */
  draft: z.boolean().default(false),
  draftExpiresAt: z.iso.datetime().nullable().default(null),
  version: z.number().int().positive(),
  graph: workflowGraphSchema,
  nodeCount: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  lastRun: z
    .object({
      id: z.string(),
      status: workflowRunStatusSchema,
      createdAt: z.iso.datetime(),
    })
    .nullable(),
  /**
   * Schedule state, so the list can show a clock and a next-run time without a
   * request per workflow (docs/scheduling.md).
   */
  schedule: z
    .object({
      count: z.number().int().positive(),
      /** False when every schedule on this workflow is paused. */
      enabled: z.boolean(),
      /** The soonest active firing. Null when all are paused or spent. */
      nextRunAt: z.iso.datetime().nullable(),
    })
    .nullable()
    .default(null),
});
export type WorkflowDto = z.infer<typeof workflowDtoSchema>;

export const nodeRunDtoSchema = z.object({
  id: z.string(),
  workflowRunId: z.string(),
  nodeId: z.string(),
  toolId: z.string(),
  status: nodeRunStatusSchema,
  attempts: z.number().int().nonnegative(),
  input: z.unknown().nullable(),
  output: z.unknown().nullable(),
  /**
   * Execution detail beside the output — HTTP status, provider and model,
   * screenshot dimensions. Deliberately not part of `output`, so it never
   * appears in the binding picker (docs/node-results.md).
   */
  metadata: z.unknown().nullable(),
  error: z.string().nullable(),
  /** Stable failure reason, for recognising a failure without matching prose. */
  errorCode: z.string().nullable(),
  /** What the operator should do about it, when the tool knew. */
  remediation: z.string().nullable(),
  jobId: z.string().nullable(),
  /**
   * When the node's Job may be admitted, from the Job — a publisher held by
   * pacing shows a countdown to it on the canvas (ADR 0026). Null when due.
   */
  scheduledFor: z.iso.datetime().nullable().default(null),
  /** Why the Job is still waiting, from the Job: "Held for pacing: …", "Waiting: YouTube posts first". */
  blockedReason: z.string().nullable().default(null),
  queuedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type NodeRunDto = z.infer<typeof nodeRunDtoSchema>;

/** `NodeRun.errorCode` / `Job.errorCode` of a publisher skipped at its account's daily limit. */
export const DAILY_LIMIT_CODE = 'DAILY_LIMIT';

/**
 * Skipped because the operator switched its platform or its channel off in
 * Settings → Publishing.
 *
 * A separate code from `DAILY_LIMIT` because the two need different words and
 * different next steps: a cap clears by itself at a time the lab can name, and
 * a switch clears when a person flips it back.
 */
export const SWITCHED_OFF_CODE = 'SWITCHED_OFF';

/**
 * Skipped because the account is benched — a confirmed policy strike or
 * termination, or three-plus flagged posts in fourteen days
 * (`policy-guard.ts`). Modelled on `SWITCHED_OFF_CODE`: never spends a daily
 * cap slot or waits its turn, since nothing is going to post. Unlike a
 * switch, there is no auto-release — it clears only when the operator runs
 * `POST /credentials/:id/unban`.
 */
export const ACCOUNT_BANNED_CODE = 'ACCOUNT_BANNED';

/**
 * Skipped because the tool was disabled while the job was already queued.
 *
 * Disabling is refused while a saved automation uses the tool, so this is the
 * manual-run case: a job submitted, then its tool switched off before the
 * scheduler reached it.
 */
export const TOOL_DISABLED_CODE = 'TOOL_DISABLED';

/**
 * Skipped because the lab-wide automation switch was off when the scheduler
 * reached this job.
 *
 * Modelled on `SWITCHED_OFF_CODE`, not `TOOL_DISABLED_CODE`: this is a
 * reversible pause an operator flips back, not a tool going away, so a job
 * held by it is CANCELLED with its node SKIPPED and the run still completes.
 */
export const AUTOMATIONS_STOPPED_CODE = 'AUTOMATIONS_STOPPED';

export const workflowRunDtoSchema = z.object({
  id: z.string(),
  workflowId: z.string(),
  workflowName: z.string(),
  workflowVersion: z.number().int().positive(),
  status: workflowRunStatusSchema,
  trigger: workflowTriggerSchema,
  error: z.string().nullable(),
  createdAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  /** Time between creation and the first node starting. */
  queueWaitMs: z.number().int().nonnegative().nullable(),
  /** Present on the detail view only — the graph as it was when the run began. */
  graph: workflowGraphSchema.optional(),
  nodeRuns: z.array(nodeRunDtoSchema).optional(),
});
export type WorkflowRunDto = z.infer<typeof workflowRunDtoSchema>;

export const listRunsQuerySchema = z.object({
  workflowId: z.string().optional(),
  status: workflowRunStatusSchema.optional(),
  take: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});
export type ListRunsQuery = z.infer<typeof listRunsQuerySchema>;

// ─── Bulk deletion of runs ───────────────────────────────────────────────────

export const bulkDeleteRunsSchema = bulkDeleteIdsSchema;
export type BulkDeleteRunsInput = z.infer<typeof bulkDeleteRunsSchema>;

/**
 * "Delete every run matching this."
 *
 * As with jobs, `status` may only name a terminal state and omitting it means
 * *all* terminal states rather than all states — a QUEUED or RUNNING run owns
 * node runs whose jobs are live in the queue.
 */
export const purgeRunsSchema = z.object({
  workflowId: z.string().optional(),
  status: z.enum(TERMINAL_RUN_STATUSES).optional(),
  olderThanDays: olderThanDaysSchema,
  limit: purgeLimitSchema,
});
export type PurgeRunsInput = z.infer<typeof purgeRunsSchema>;


// ─── Approval gates ──────────────────────────────────────────────────────────

/**
 * A pause in a run, waiting on a person.
 *
 * The row exists so the decision — and who made it, and when — survives the
 * run, an API restart, and an export. Keeping it in Redis would lose an
 * in-flight approval on `docker compose down` with no error, which is the same
 * argument ADR 0014 makes about schedules.
 */
export const APPROVAL_DECISIONS = [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'REGENERATE',
  'CHANGES_REQUESTED',
  'EXPIRED',
  'CANCELLED',
] as const;
export const approvalDecisionSchema = z.enum(APPROVAL_DECISIONS);
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

/**
 * The decisions a person actually chooses, in the order they are offered.
 *
 * `PENDING` is the absence of one, and `EXPIRED`/`CANCELLED` are outcomes
 * nobody picked — so none of the three belongs on a button, and none is a
 * legal body on the decide endpoint.
 */
export const REVIEWER_DECISIONS = [
  'APPROVED',
  'REJECTED',
  'REGENERATE',
  'CHANGES_REQUESTED',
] as const;
export const reviewerDecisionSchema = z.enum(REVIEWER_DECISIONS);
export type ReviewerDecision = z.infer<typeof reviewerDecisionSchema>;

/**
 * What each decision is called, and how it looks, wherever it is shown.
 *
 * One table so the dashboard, the Discord buttons and the edge labels cannot
 * drift — the same argument that keeps `STATE_STYLES` single for job states.
 * The emoji are Discord's button labels; the dashboard uses `label` alone.
 */
export const DECISION_PRESENTATION: Record<
  ReviewerDecision,
  { label: string; emoji: string; tone: 'positive' | 'negative' | 'neutral' }
> = {
  APPROVED: { label: 'Approve', emoji: '✅', tone: 'positive' },
  REJECTED: { label: 'Reject', emoji: '❌', tone: 'negative' },
  REGENERATE: { label: 'Regenerate', emoji: '🔄', tone: 'neutral' },
  CHANGES_REQUESTED: { label: 'Request changes', emoji: '✏️', tone: 'neutral' },
};

/**
 * Whether a decision needs the reviewer to say why.
 *
 * "Regenerate" and "Request changes" both exist to carry an instruction to a
 * downstream node, and one with an empty instruction is indistinguishable from
 * a rejection that spent GPU quota. Discord collects it in a modal.
 */
export function decisionNeedsFeedback(decision: ReviewerDecision): boolean {
  return decision === 'REGENERATE' || decision === 'CHANGES_REQUESTED';
}

export const approvalDtoSchema = z.object({
  id: z.string(),
  workflowRunId: z.string(),
  nodeId: z.string(),
  title: z.string(),
  instructions: z.string(),
  decision: approvalDecisionSchema,
  /** What the node was given, so a reviewer can see what they are approving. */
  context: z.unknown().nullable(),
  /** The artifacts under review: the gate's own files, and what its upstream nodes produced. */
  attachments: z.array(z.string()).default([]),
  /** What to paste where, for a person who posts by hand (docs/upload-kit.md). Empty when the gate was given none. */
  kit: uploadKitSchema.default([]),
  decidedBy: z.string().nullable(),
  /** The reviewer's display name as it was when they decided. */
  reviewerName: z.string().nullable(),
  decidedAt: z.iso.datetime().nullable(),
  comment: z.string().nullable(),
  /** Which channel carried this to a human — `dashboard`, `discord`, `mobile`. */
  provider: z.string(),
  /** What the review is about — an automated topic's label — for grouping on the phone. */
  category: z.string().nullable().default(null),
  /** When it stops waiting on its own. Null means it waits indefinitely. */
  expiresAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type ApprovalDto = z.infer<typeof approvalDtoSchema>;

export const decideApprovalSchema = z.object({
  decision: reviewerDecisionSchema,
  comment: z.string().max(2000).optional(),
});
export type DecideApprovalInput = z.infer<typeof decideApprovalSchema>;

/**
 * What the approval gate does when nobody answers in time.
 *
 * Defaults to `fail`, and deliberately: a gate exists because someone wanted a
 * say, and silently taking the happy path because they were asleep is the one
 * outcome that makes the gate worse than not having it. The permissive options
 * exist for a gate that is a courtesy rather than a control.
 */
export const TIMEOUT_BEHAVIOURS = [
  'fail',
  'reject',
  'approve',
  'regenerate',
  'continue',
] as const;
export const timeoutBehaviourSchema = z.enum(TIMEOUT_BEHAVIOURS);
export type TimeoutBehaviour = z.infer<typeof timeoutBehaviourSchema>;

/** The decision an elapsed timeout records, given the configured behaviour. */
export function decisionOnTimeout(behaviour: TimeoutBehaviour): ApprovalDecision {
  switch (behaviour) {
    case 'approve':
      return 'APPROVED';
    case 'regenerate':
      return 'REGENERATE';
    case 'reject':
      return 'REJECTED';
    // `fail` and `continue` both stop waiting without a human verdict; what
    // separates them is what the *run* does next, not what was decided.
    case 'fail':
    case 'continue':
      return 'EXPIRED';
  }
}
