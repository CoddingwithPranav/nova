import type { HttpClient } from '@homelab/tool-sdk';
import type { ReviewerDecision } from '@homelab/shared';

/**
 * Asking a person, wherever they are.
 *
 * The workflow engine knows nothing about Discord, and must not: the gate is
 * an engine state (ADR 0016) and *where the question is asked* is a delivery
 * detail. Adding Telegram, Slack or email later is a file here and an entry in
 * the registry — nothing in the orchestrator changes.
 *
 * **Deliberately not `waitForDecision(id): Promise<Decision>`.** A promise
 * that resolves in six hours is precisely the blocking model ADR 0016 removed:
 * something has to hold it, and that something is a process that will be
 * restarted. Instead a provider *delivers* decisions by calling the resolver
 * it was given — a Discord button click is an event arriving on a socket, not
 * the end of an await — and the durable state is the `ApprovalRequest` row
 * throughout. A restart loses nothing because nothing was in memory.
 */

/** What a reviewer is being asked, and what they need to see to answer. */
export interface ApprovalRequestInput {
  approvalId: string;
  workflowRunId: string;
  workflowId: string;
  nodeId: string;
  title: string;
  instructions: string;
  /** Whatever the node was given, rendered for a human. */
  context: unknown;
  /** Artifacts to show. The provider decides how to deliver each. */
  files: readonly ApprovalFile[];
  expiresAt: Date | null;
  /** Empty means anyone who can see the channel. */
  allowedUserIds: readonly string[];
  allowedRoleIds: readonly string[];
  /** Overrides the credential's default channel. */
  channelId?: string;
}

/**
 * A file to put in front of the reviewer.
 *
 * `open` is a thunk rather than a buffer: most reviews attach a video, and
 * holding several tens of megabytes in memory for a message that may never be
 * sent — because the file is oversized, or the channel is gone — is the same
 * mistake the artifact pipeline avoids by streaming everywhere else.
 */
export interface ApprovalFile {
  artifactId: string;
  filename: string;
  mimeType: string;
  bytes: number;
  open(): Promise<NodeJS.ReadableStream>;
  /**
   * A smaller stand-in, built only if the original is too large to send.
   *
   * Returning null means there is no way to show this one, and the provider
   * says so in the message rather than failing the workflow — a review that
   * arrives without one of five attachments is still reviewable.
   */
  preview?(): Promise<{ filename: string; stream: NodeJS.ReadableStream } | null>;
  /**
   * A signed, expiring link to the whole file, needing no sign-in.
   *
   * The attachment is often a stand-in — Discord's cap turns a full episode
   * into thirty seconds of it — and a reviewer on a phone wants to play the
   * real thing before approving. Minted by the worker from
   * `ctx.shareArtifact`'s machinery, valid until the approval itself expires,
   * and absent when the lab has no public address: an unreachable link is
   * worse than none.
   */
  url?: string;
}

/** Where the provider put the message, so it can be edited once decided. */
export interface ApprovalPlacement {
  channelId: string | null;
  messageId: string | null;
}

export interface ProviderContext {
  http: HttpClient;
  credentials: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

export interface HumanApprovalProvider {
  readonly id: string;
  readonly label: string;

  /** Puts the question in front of a person. */
  createApproval(
    request: ApprovalRequestInput,
    ctx: ProviderContext,
  ): Promise<ApprovalPlacement>;

  /**
   * Withdraws it — the run was cancelled, or another branch failed.
   *
   * Best effort by contract: the row is already terminal by the time this
   * runs, so a provider that cannot reach its channel must not turn a settled
   * approval into a failure.
   */
  cancelApproval(placement: ApprovalPlacement, ctx: ProviderContext): Promise<void>;

  /**
   * Reflects the outcome where the question was asked.
   *
   * Not cosmetic: a decided approval whose message still shows live buttons is
   * how the same gate gets clicked twice, and how a reviewer cannot tell what
   * already happened.
   */
  announceDecision?(
    placement: ApprovalPlacement,
    outcome: { decision: ReviewerDecision; reviewerName: string | null; feedback: string },
    ctx: ProviderContext,
  ): Promise<void>;
}
