import { z } from 'zod';
import { credential, defineTool, fileReferenceList, ui } from '@homelab/tool-sdk';
import {
  normaliseUploadKit,
  reviewerDecisionSchema,
  timeoutBehaviourSchema,
  toolResult,
  uploadKitSchema,
  type ReviewerDecision,
} from '@homelab/shared';

/**
 * A human approval gate.
 *
 * The one node in this repo that a tool cannot fully be. Everything else here
 * runs, produces something, and finishes; this one has to stop and wait —
 * possibly for hours, possibly overnight — for a person.
 *
 * **It could not be an ordinary blocking tool.** A job that sleeps for six
 * hours holds a worker slot and a resource reservation the entire time,
 * starving every other job that needs them, and dies with the worker on a
 * restart. So the *waiting* lives in the engine: the orchestrator sees
 * `approval: true` on the manifest, writes an `ApprovalRequest` row, marks the
 * node WAITING, and enqueues nothing (ADR 0016).
 *
 * This definition is still a real tool, and that is the point. It keeps its
 * palette entry, its generated config panel, its binding picker and its place
 * in the run view without any of them learning a new node kind — the same
 * argument ADR 0013 makes for triggers, and ADR 0008 one level up.
 *
 * `execute` runs *after* the decision, to shape the node's output. It never
 * runs before one.
 */

const inputSchema = z.object({
  title: z
    .string()
    .min(1)
    .max(200)
    .default('Approve before publishing')
    .describe('What the reviewer is being asked'),

  instructions: ui(
    z
      .string()
      .max(4000)
      .default('')
      .describe('What to check before approving'),
    { control: 'textarea' },
  ),

  /**
   * Bound from upstream, and shown to the reviewer.
   *
   * Without it an approval screen says "approve?" and nothing else, and the
   * reviewer has to open every upstream node to find out what they are
   * approving. Usually a title, a description and a thumbnail reference.
   */
  context: ui(
    z.unknown().optional().describe('What to show the reviewer — bind it from upstream'),
    { control: 'json' },
  ),

  /**
   * What a person pastes where, when they post by hand (docs/upload-kit.md).
   *
   * Bound from `product.promo`'s or `product.package`'s `kit`, or built from an
   * idea node's captions. The card shows each platform's title, caption,
   * hashtags and settings with copy buttons, and its files beside them.
   */
  uploadKit: ui(
    z.unknown().optional().describe('An upload kit — per platform, what to paste and which file to post. Bind a node\'s "kit".'),
    { control: 'json', label: 'Upload kit' },
  ),

  /**
   * The outcome, written by the orchestrator when the run resumes.
   *
   * Declared in the schema because `toolRegistry.validateInput` strips fields
   * a tool did not declare, and hidden from the form because nothing an
   * operator types here would survive — the same arrangement a trigger's
   * `payloadField` uses.
   */
  decision: ui(
    z
      .object({
        verdict: reviewerDecisionSchema.optional(),
        // Kept so a row decided before four-way decisions existed still
        // resolves to the right verdict rather than to undefined.
        approved: z.boolean().optional(),
        decidedBy: z.string().nullable().optional(),
        reviewerName: z.string().nullable().optional(),
        decidedAt: z.string().nullable().optional(),
        comment: z.string().optional(),
        timedOut: z.boolean().optional(),
      })
      .optional()
      .describe('Filled in when the decision is made'),
    { hidden: true },
  ),

  /**
   * Where the review is asked for.
   *
   * The dashboard needs nothing configured and is always available, which is
   * why it stays the fallback rather than being replaced: a Discord outage or
   * a rotated token would otherwise strand every waiting run with no way to
   * resolve it.
   */
  provider: ui(
    z.enum(['dashboard', 'discord', 'mobile']).default('dashboard').describe('Where to ask for the review'),
    {
      control: 'select',
      options: [
        { value: 'dashboard', label: 'Dashboard', detail: 'the Approvals page' },
        { value: 'discord', label: 'Discord', detail: 'a channel, with buttons' },
        { value: 'mobile', label: 'Phone app', detail: 'the Review tab, and the dashboard' },
      ],
    },
  ),

  category: z
    .string()
    .max(120)
    .optional()
    .describe('What this review is about — a topic or channel. The phone groups its Review tab by it.'),

  credentialId: credential('discord', {
    label: 'Discord bot',
    optional: true,
  }).describe('Which bot posts the review'),

  channelId: ui(
    z.string().max(40).optional().describe('Channel to post in. Defaults to the bot’s.'),
    { showWhen: { field: 'provider', equals: ['discord'] } },
  ),

  /**
   * Who may decide.
   *
   * Empty means anyone who can see the channel, which is a legitimate setup
   * for a private server and a bad one for anything else — so it is stated
   * rather than assumed, and the message says which applies.
   */
  allowedUserIds: ui(
    z
      .string()
      .max(500)
      .default('')
      .describe('Discord user ids allowed to decide, comma separated. Empty means anyone.'),
    { showWhen: { field: 'provider', equals: ['discord'] } },
  ),
  allowedRoleIds: ui(
    z
      .string()
      .max(500)
      .default('')
      .describe('Discord role ids allowed to decide, comma separated.'),
    { showWhen: { field: 'provider', equals: ['discord'] } },
  ),

  /**
   * Files to show the reviewer.
   *
   * Bound from upstream, and pushed to Discord as attachments rather than
   * linked: a homelab has no public URL, so a link would be unreachable from
   * Discord's client. Anything over the server's limit is sent as a generated
   * preview instead.
   */
  files: ui(
    // A real file list rather than `z.array(z.unknown())`. Both accept the same
    // bindings, but the bare array rendered as a generic field: a reviewer's
    // attachments could only be bound from upstream, never chosen from the
    // library or uploaded, which is exactly what someone assembling a review
    // by hand wants to do.
    fileReferenceList({
      label: 'Attachments',
      describe: 'Files to attach for review — chosen here, uploaded, or bound from an upstream node',
      max: 10,
      // Optional rather than `.default([])`. A generated form must not seed an
      // optional field, and this one is hidden unless the provider is Discord —
      // a default would be sent as a chosen value from a control nobody saw.
      // `openFiles` in the worker already treats anything that is not an array
      // as no attachments.
    }).optional(),
    { showWhen: { field: 'provider', equals: ['discord'] } },
  ),

  /**
   * Send the message and carry on, instead of stopping the run.
   *
   * For checking delivery — that the bot can reach the channel, that the
   * attachments arrive, that the buttons render — without holding a real
   * workflow open waiting for someone to press one. The gate still posts;
   * it simply does not wait, and reports `decision: APPROVED` so whatever is
   * downstream of the approved branch runs.
   *
   * Off by default, and it should stay off in anything real: a gate that does
   * not wait is not a gate.
   */
  waitForApproval: ui(
    z.boolean().default(true).describe('Stop the run until somebody decides'),
    { label: 'Wait for a decision' },
  ),

  /**
   * Zero waits indefinitely.
   *
   * A timeout is not a nicety: a scheduled workflow that parks forever on an
   * approval nobody saw accumulates one stuck run per firing, and each holds a
   * row, a queue entry and a place in the run list.
   */
  timeoutHours: ui(
    z
      .number()
      .int()
      .min(0)
      .max(720)
      .default(48)
      .describe('Give up after this long. 0 waits indefinitely.'),
    { control: 'duration', unit: 'h' },
  ),

  /**
   * What an expiry means.
   *
   * Rejecting is the default, and deliberately: this gate exists on the path to
   * publishing something, and "nobody looked at it" must not become "so we
   * published it".
   */
  onTimeout: ui(
    timeoutBehaviourSchema.default('fail').describe('What happens if nobody decides in time'),
    {
      control: 'select',
      options: [
        { value: 'fail', label: 'Fail the run', detail: 'safest, and the default' },
        { value: 'reject', label: 'Reject', detail: 'takes the rejected branch' },
        { value: 'regenerate', label: 'Regenerate', detail: 'takes the regenerate branch' },
        { value: 'approve', label: 'Approve', detail: 'only for a courtesy gate' },
        { value: 'continue', label: 'Continue', detail: 'carry on with no verdict' },
      ],
    },
  ),
});

const outputSchema = z.object({
  /**
   * What the reviewer chose. **This is the field edges route on** — its enum
   * is what `validateGraph` checks a connection's condition against.
   */
  decision: reviewerDecisionSchema,
  /** True only for APPROVED. Kept so existing graphs binding it still work. */
  approved: z.boolean(),
  /**
   * What the reviewer typed, and the reason this node is worth more than a
   * yes/no: a downstream generator binds to it to know what to change.
   */
  feedback: z.string(),
  approvalId: z.string(),
  reviewer: z.object({
    id: z.string().nullable(),
    name: z.string().nullable(),
  }),
  decidedBy: z.string().nullable(),
  decidedAt: z.string().nullable(),
  /** Retained alongside `feedback`, which is the name the brief uses. */
  comment: z.string(),
  timedOut: z.boolean(),
  /** Passed straight through, so downstream nodes can bind what was reviewed. */
  context: z.unknown(),
  /** The upload kit, as the reviewer saw it. */
  kit: uploadKitSchema,
});

export const approvalTool = defineTool({
  id: 'approval.request',
  name: 'Human Approval',
  version: '2.0.0',
  description:
    'Pause the run and ask a person — in the dashboard, Discord or the phone app — to approve, reject, or ask for changes.',
  category: 'utility',
  inputSchema,
  outputSchema,

  /**
   * The flag the orchestrator reads. Everything else about this tool is
   * ordinary; this one field is what makes the run park instead of enqueue.
   */
  approval: true,

  // Reserves nothing, and cannot: a waiting run holds no resources at all.
  timeoutMs: 60_000,
  retry: { attempts: 1, backoffMs: 0 },
  idempotent: true,
  node: { icon: 'UserCheck' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  /**
   * Runs after the decision, never before it.
   *
   * The orchestrator injects the outcome into `decision` when it resumes the
   * node, so all this does is shape it into the node's output. A rejection
   * fails the run through the orchestrator rather than by throwing here —
   * "the reviewer said no" is a decision, not an error, and it should not
   * arrive as a red node with a stack trace.
   */
  async execute(input, ctx) {
    const decision = input.decision;

    // `verdict` is the four-way field; `approved` is what rows written before
    // it existed carry. Reading both means an in-flight approval survives the
    // upgrade rather than resuming as undefined.
    // With `waitForApproval: false` nobody was ever asked, so there is no
    // verdict to read. It reports APPROVED so the approved branch runs and
    // the delivery check reaches whatever is downstream — never a silent
    // rejection, which would look like a failure of the thing being tested.
    const verdict: ReviewerDecision = !input.waitForApproval
      ? 'APPROVED'
      : (decision?.verdict ?? (decision?.approved === true ? 'APPROVED' : 'REJECTED'));
    const feedback = decision?.comment ?? '';

    return toolResult(
      {
        decision: verdict,
        approved: verdict === 'APPROVED',
        feedback,
        approvalId: ctx.nodeId ?? '',
        reviewer: {
          id: decision?.decidedBy ?? null,
          name: decision?.reviewerName ?? null,
        },
        decidedBy: decision?.decidedBy ?? null,
        decidedAt: decision?.decidedAt ?? null,
        comment: feedback,
        timedOut: decision?.timedOut === true,
        context: input.context ?? null,
        kit: normaliseUploadKit(input.uploadKit),
      },
      {
        metadata: {
          title: input.title,
          provider: input.provider,
          decision: verdict,
          decidedBy: decision?.decidedBy ?? null,
          reviewerName: decision?.reviewerName ?? null,
          timedOut: decision?.timedOut === true,
        },
      },
    );
  },
});
