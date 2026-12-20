import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@homelab/db';
import {
  REEL_FREQUENCIES,
  isReelApprovalContext,
  replacedTopicOf,
  resolveLabSettings,
  topicKey,
  type ReelApprovalChannels,
  type ReviewTopic,
  decisionOnTimeout,
  normaliseUploadKit,
  timeoutBehaviourSchema,
  type ApprovalDto,
  type DecideApprovalInput,
  type ReviewerDecision,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { QueueService } from '../queue/queue.service.js';
import { EventsService } from '../events/events.service.js';
import { IdeasService } from '../ideas/ideas.service.js';
import { GatewayService } from '../gateway/gateway.service.js';

/**
 * The reviewer's queue, and what happens when they decide.
 *
 * A decision does two things: it records who said what, and it un-parks the
 * run. The second is deliberately not "resume the node" as a special path —
 * the node goes back to PENDING with the outcome written into its resolved
 * input, and the ordinary orchestrator picks it up on the next advance. One
 * execution path, the same one every other node uses (ADR 0005).
 */
@Injectable()
export class ApprovalsService {
  private readonly logger = new Logger(ApprovalsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly events: EventsService,
    private readonly ideas: IdeasService,
    private readonly gateway: GatewayService,
  ) {}

  async list(options: { pending?: boolean; workflowRunId?: string } = {}): Promise<ApprovalDto[]> {
    const rows = await this.prisma.client.approvalRequest.findMany({
      where: {
        ...(options.pending === false ? {} : { decision: 'PENDING' as const }),
        ...(options.workflowRunId ? { workflowRunId: options.workflowRunId } : {}),
      },
      // Oldest first: a review queue is worked from the front, and the thing
      // waiting longest is the thing holding up a run.
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    return rows.map(toDto);
  }

  /**
   * What a phone can choose to be notified about (docs/mobile.md, Push): the
   * Ideas topics — an automated topic's reviews carry its label — and every
   * category a phone review has actually carried in the last 90 days, one
   * entry per `topicKey`. "Other" is the phone's own switch, not an entry.
   */
  async topics(now = new Date()): Promise<ReviewTopic[]> {
    const since = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    const [settings, seen, waiting] = await Promise.all([
      this.prisma.client.labSetting.findMany({ where: { key: 'ideas' } }),
      this.prisma.client.approvalRequest.findMany({
        where: { provider: 'mobile', category: { not: null }, createdAt: { gte: since } },
        select: { category: true },
        distinct: ['category'],
      }),
      this.prisma.client.approvalRequest.groupBy({
        by: ['category'],
        where: { provider: 'mobile', decision: 'PENDING', category: { not: null } },
        _count: { _all: true },
      }),
    ]);
    const topics = new Map<string, ReviewTopic>();
    const add = (label: string, source: ReviewTopic['source']) => {
      const key = topicKey(label);
      if (key && !topics.has(key)) topics.set(key, { key, label: label.trim(), source, pending: 0 });
    };
    for (const niche of resolveLabSettings(settings).ideas.niches) add(niche.label, 'topic');
    for (const row of seen) if (row.category) add(row.category, 'history');
    for (const row of waiting) {
      const topic = row.category ? topics.get(topicKey(row.category)) : undefined;
      if (topic) topic.pending += row._count._all;
    }
    return [...topics.values()].sort((a, b) => a.label.localeCompare(b.label));
  }

  async get(id: string): Promise<ApprovalDto> {
    const row = await this.prisma.client.approvalRequest.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`No approval "${id}"`);
    return toDto(row);
  }

  /**
   * Records a decision and lets the run continue.
   *
   * The compare-and-swap on `decision: 'PENDING'` is what makes two reviewers
   * pressing Approve at the same moment safe: the second finds nothing to
   * update and is told the decision is already made, rather than both
   * resuming the same node twice.
   */
  async decide(
    id: string,
    input: DecideApprovalInput,
    userId: string | null,
    reviewer?: { id: string; name: string },
  ): Promise<ApprovalDto> {
    const claimed = await this.prisma.client.approvalRequest.updateMany({
      where: { id, decision: 'PENDING' },
      data: {
        decision: input.decision,
        decidedBy: reviewer?.id ?? userId,
        reviewerName: reviewer?.name ?? null,
        decidedAt: new Date(),
        comment: input.comment ?? null,
      },
    });

    if (claimed.count === 0) {
      const existing = await this.prisma.client.approvalRequest.findUnique({ where: { id } });
      if (!existing) throw new NotFoundException(`No approval "${id}"`);
      throw new BadRequestException(
        `This was already ${existing.decision.toLowerCase()}${
          existing.decidedAt ? ` on ${existing.decidedAt.toISOString().slice(0, 10)}` : ''
        }.`,
      );
    }

    const row = await this.prisma.client.approvalRequest.findUniqueOrThrow({ where: { id } });
    await this.resume(row, {
      verdict: input.decision,
      decidedBy: reviewer?.id ?? userId,
      reviewerName: reviewer?.name ?? null,
      decidedAt: (row.decidedAt ?? new Date()).toISOString(),
      comment: input.comment ?? '',
      timedOut: false,
    });

    return toDto(row);
  }

  /**
   * Un-parks a node run after a decision.
   *
   * **Every decision resumes the node.** It was only approval before, and a
   * rejection *failed* it — which was reasonable when there were two outcomes
   * and no way to route on them, and is wrong now: "regenerate" has to reach a
   * generator, and a rejection that fails the run reports a broken automation
   * for a person choosing "no".
   *
   * So the outcome is written into the node's resolved input and the node goes
   * back to PENDING. The next advance sees a ready node with a decision
   * already present, enqueues it, and the tool shapes the decision into its
   * output. Where the run goes next is then the *graph's* business — the
   * conditional edges leaving the node — not this method's (ADR 0019).
   *
   * The one exception is a timeout configured to `fail`, which is not a
   * decision at all: nobody chose anything, and the run stops.
   */
  async resume(
    row: { id: string; nodeRunId: string; workflowRunId: string; nodeId: string },
    decision: {
      verdict: ReviewerDecision;
      decidedBy: string | null;
      reviewerName: string | null;
      decidedAt: string;
      comment: string;
      timedOut: boolean;
      /** Set only by an expiry whose behaviour is `fail`. */
      failRun?: boolean;
    },
  ): Promise<void> {
    const nodeRun = await this.prisma.client.nodeRun.findUnique({ where: { id: row.nodeRunId } });
    if (!nodeRun) return;

    // A final review was delivered and its run finished when it reached the
    // phone — nothing waits on the decision, so it is recorded on the node
    // and nothing is resumed. Not even an expiry fails a finished run.
    const output = nodeRun.output as Record<string, unknown> | null;
    if (nodeRun.status === 'COMPLETED' && output?.['delivered'] === true) {
      const verdict = decision.failRun ? 'EXPIRED' : decision.verdict;
      await this.prisma.client.nodeRun.update({
        where: { id: row.nodeRunId },
        data: {
          output: {
            ...output,
            decision: verdict,
            approved: verdict === 'APPROVED',
            feedback: decision.comment,
            decidedAt: decision.decidedAt,
          } as Prisma.InputJsonValue,
          resolvedInput: {
            ...((nodeRun.resolvedInput as Record<string, unknown> | null) ?? {}),
            decision,
          } as Prisma.InputJsonValue,
        },
      });
      this.logger.log(`Approval ${row.id} decided ${verdict}; its run had already finished at delivery`);

      // A reel-import review is the one delivered gate with a standing
      // automation behind its verdict (reel-to-automation Task 7, amended —
      // this used to be a worker listener on a Job completion that could
      // never fire for a delivered gate; see docs in the task's own report).
      // `context` is the node's *resolved input* (what Task 5's graph bound
      // on the node, carried on `NodeRun.resolvedInput` since the node was
      // parked) — never `output`, which `deliverSinkGate` overwrites wholesale
      // with `{ delivered, approvalId }` and which this branch just extended;
      // it never held `context` in the first place.
      const context = (nodeRun.resolvedInput as Record<string, unknown> | null)?.['context'] as
        | { kind?: string }
        | null
        | undefined;
      // A topic's first approved video is its one-time verification: the
      // video posts and the topic posts on its own from then on.
      if (verdict === 'APPROVED' && row.nodeId === 'review' && !(context && typeof context === 'object' && context.kind === 'reel-approval')) {
        try {
          await this.ideas.approveTopicVideo(row.workflowRunId, decision.decidedBy);
        } catch (cause) {
          this.logger.warn(`Review ${row.id} approved, but posting it failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      if (context && typeof context === 'object' && context.kind === 'reel-approval') {
        try {
          await this.applyReelDecision(row.workflowRunId, verdict, decision, context);
        } catch (cause) {
          // The decision is already recorded above — that write is the
          // primary contract and must stand whatever happens next. Standing
          // up (or tearing down) the automation is a secondary effect; a
          // failure here must never make the approval decision itself look
          // like it failed.
          this.logger.warn(
            `Reel review ${row.id} decided ${verdict}, but the automation step failed: ${
              cause instanceof Error ? cause.message : String(cause)
            }`,
          );
        }
      }
      return;
    }

    if (decision.failRun) {
      const message = 'Nobody decided this in time';
      await this.prisma.client.nodeRun.update({
        where: { id: row.nodeRunId },
        data: {
          status: 'FAILED',
          error: message,
          errorCode: 'APPROVAL_TIMEOUT',
          remediation:
            'Decide it next time, raise the timeout, or set this gate to reject or continue on timeout.',
          finishedAt: new Date(),
        },
      });
      await this.failWaitingJob(row.nodeRunId, message);
    } else {
      const resolvedInput = {
        ...((nodeRun.resolvedInput as Record<string, unknown> | null) ?? {}),
        decision,
      };

      await this.prisma.client.nodeRun.update({
        where: { id: row.nodeRunId },
        data: {
          status: 'PENDING',
          resolvedInput: resolvedInput as Prisma.InputJsonValue,
          error: null,
        },
      });

      // The Job that has been sitting WAITING since the node was parked now
      // has something to run. Moving it to QUEUED rather than creating a
      // second job is what keeps `nodeRunId` unique and lets one Job span the
      // node's whole life (ADR 0019).
      await this.releaseWaitingJob(row.nodeRunId, resolvedInput);
    }

    this.events.emit({
      type: 'workflow.node',
      workflowRunId: row.workflowRunId,
      nodeId: row.nodeId,
      toolId: nodeRun.toolId,
      status: decision.failRun ? 'FAILED' : 'PENDING',
    });

    await this.queue.advanceWorkflow(row.workflowRunId);
    this.logger.log(
      `Approval ${row.id} decided ${decision.verdict}; run ${row.workflowRunId} resumed`,
    );
  }

  /**
   * The reel-import review's verdict, applied in-process.
   *
   * Approving does more than record a decision — it posts the reviewed video
   * to the chosen channels (`IdeasService.publishReelVideo`) and turns the
   * one-off idea into a standing automation under the same character series
   * (`automateFromReel`); rejecting discards the idea, its run, its files and
   * its workflow (`discardReelIdea`). The idea itself is not on the
   * approval row or the node's resolved input: it is found the same way a
   * worker listener would have (reel-to-automation Task 7's original design,
   * before the trigger moved in-process) — the `inspire` node's `Job.id` on
   * this same `WorkflowRun`, then the `ContentIdea` row whose `jobId`
   * matches it.
   */
  private async applyReelDecision(
    workflowRunId: string,
    verdict: ReviewerDecision | 'EXPIRED',
    decision: { comment: string; decidedBy: string | null },
    context?: unknown,
  ): Promise<void> {
    if (verdict !== 'APPROVED' && verdict !== 'REJECTED') return;

    const inspireRun = await this.prisma.client.nodeRun.findFirst({
      where: { workflowRunId, nodeId: 'inspire' },
      select: { job: { select: { id: true } } },
    });
    if (!inspireRun?.job?.id) return;

    const idea = await this.prisma.client.contentIdea.findFirst({ where: { jobId: inspireRun.job.id } });
    if (!idea) return;

    if (verdict !== 'APPROVED') {
      await this.ideas.discardReelIdea(idea.id, workflowRunId, decision.decidedBy);
      return;
    }

    const channels = channelsFromComment(decision.comment);
    // The key the run actually drew its character sheet under — the
    // `character` node's resolved `series` — so the automation reuses that
    // cast rather than drawing a new one (ADR 0035).
    const characterRun = await this.prisma.client.nodeRun.findFirst({
      where: { workflowRunId, nodeId: 'character' },
      select: { resolvedInput: true },
    });
    const series = (characterRun?.resolvedInput as Record<string, unknown> | null)?.['series'];
    const seriesKey = typeof series === 'string' && series.trim() !== '' ? series.trim() : undefined;

    // A change of an existing channel's idea: the channels are the topic's
    // own, so nothing is created or picked — the reviewed video posts to
    // them and the topic and its automation take the reel's idea.
    const replace = replacedTopicOf(context);
    if (replace) {
      const topic = await this.ideas.findTopic(replace.key);
      const failures: string[] = [];
      try {
        await this.ideas.publishReelVideo(workflowRunId, { youtubeChannel: topic?.youtubeChannel, facebookPage: topic?.facebookPage }, decision.decidedBy);
      } catch (cause) {
        failures.push(`publishing the reviewed video: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      try {
        const packageRun = await this.prisma.client.nodeRun.findFirst({ where: { workflowRunId, nodeId: 'package' }, select: { output: true } });
        const cast = (packageRun?.output as Record<string, unknown> | null)?.['cast'];
        await this.ideas.repointTopicFromReel(replace.key, idea.id, decision.decidedBy, {
          seriesKey,
          ...(typeof cast === 'string' ? { cast } : {}),
          ...(isReelApprovalContext(context) ? { sourceUrl: context.sourceUrl } : {}),
        });
      } catch (cause) {
        failures.push(`changing ${replace.label}'s idea: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      if (failures.length) throw new Error(failures.join('; '));
      return;
    }

    // Posting what was just reviewed and standing up the automation are
    // independent: one failing must not stop the other.
    const failures: string[] = [];
    // Checked on the review card instead of picking an existing Page: make
    // it first, through the same gateway call Settings → Gateway → Channels'
    // "Create a new" form uses, and use the result as `facebookPage` below.
    // A failure here joins `failures` rather than aborting the YouTube side.
    if (channels.createFacebookPage) {
      const { gatewayCredentialId, account, name, category } = channels.createFacebookPage;
      try {
        const created = await this.gateway.createChannel(gatewayCredentialId, { platform: 'FACEBOOK', account, name, category }, decision.decidedBy ?? undefined);
        channels.facebookPage = created.id;
      } catch (cause) {
        failures.push(`creating the Facebook Page: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    // Same idea, for a brand-new YouTube channel.
    if (channels.createYoutubeChannel) {
      const { gatewayCredentialId, account, name } = channels.createYoutubeChannel;
      try {
        const created = await this.gateway.createChannel(gatewayCredentialId, { platform: 'YOUTUBE', account, name }, decision.decidedBy ?? undefined);
        channels.youtubeChannel = created.id;
      } catch (cause) {
        failures.push(`creating the YouTube channel: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    try {
      await this.ideas.publishReelVideo(workflowRunId, channels, decision.decidedBy);
    } catch (cause) {
      failures.push(`publishing the reviewed video: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    try {
      const packageRun = await this.prisma.client.nodeRun.findFirst({ where: { workflowRunId, nodeId: 'package' }, select: { output: true } });
      const cast = (packageRun?.output as Record<string, unknown> | null)?.['cast'];
      await this.ideas.automateFromReel(idea.id, channels, decision.decidedBy, seriesKey, typeof cast === 'string' ? cast : undefined);
    } catch (cause) {
      failures.push(`standing up the automation: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    if (failures.length) throw new Error(failures.join('; '));
  }

  /**
   * Hands the parked Job back to the scheduler.
   *
   * Deliberately QUEUED and not straight onto the execution queue: the job has
   * to be admitted against the resource budget like any other, and a gate that
   * jumped the queue on release would let an approval bypass admission.
   */
  private async releaseWaitingJob(
    nodeRunId: string,
    resolvedInput: Record<string, unknown>,
  ): Promise<void> {
    const job = await this.prisma.client.job.findUnique({ where: { nodeRunId } });
    if (!job || job.status !== 'WAITING') return;

    await this.prisma.client.job.update({
      where: { id: job.id },
      data: {
        status: 'QUEUED',
        blockedReason: null,
        // **The input is rewritten, not just the status.** The job was created
        // when the node parked, which is necessarily before anyone decided —
        // so its stored input has no decision in it. Left alone, the worker
        // would run the gate with an absent verdict and the tool would read
        // that as a rejection, which is exactly the bug this line fixes: every
        // decision came out REJECTED however the reviewer voted.
        input: resolvedInput as Prisma.InputJsonValue,
        events: { create: { level: 'INFO', message: 'Decision received; queued to run' } },
      },
    });
    this.events.emit({
      type: 'job.status',
      jobId: job.id,
      toolId: job.toolId,
      status: 'QUEUED',
    });
  }

  /** The same row, when the gate timed out and the run stops. */
  private async failWaitingJob(nodeRunId: string, message: string): Promise<void> {
    const job = await this.prisma.client.job.findUnique({ where: { nodeRunId } });
    if (!job || job.status !== 'WAITING') return;

    await this.prisma.client.job.update({
      where: { id: job.id },
      data: {
        status: 'FAILED',
        error: message,
        errorCode: 'APPROVAL_TIMEOUT',
        finishedAt: new Date(),
        blockedReason: null,
        events: { create: { level: 'ERROR', message } },
      },
    });
    this.events.emit({
      type: 'job.status',
      jobId: job.id,
      toolId: job.toolId,
      status: 'FAILED',
      error: message,
    });
  }

  /**
   * Times out approvals nobody acted on.
   *
   * Called from the worker's dispatcher tick. Without it a scheduled workflow
   * with a gate accumulates one parked run per firing, each holding a row and a
   * place in the run list, and none of them will ever finish.
   *
   * The default outcome is rejection, set on the node: this gate sits on the
   * path to publishing, and "nobody looked at it" must never become "so we
   * published it".
   */
  @Interval(60_000)
  async sweepExpired(): Promise<void> {
    try {
      const expired = await this.expire();
      if (expired > 0) this.logger.log(`Expired ${expired} approval(s) nobody acted on`);
    } catch (error) {
      // Never allowed to stop the interval. The same reasoning the artifact
      // reconciler uses: a maintenance sweep that throws takes itself out of
      // service permanently, which is worse than the thing it was fixing.
      this.logger.warn(
        `Approval sweep failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async expire(now = new Date()): Promise<number> {
    const due = await this.prisma.client.approvalRequest.findMany({
      where: { decision: 'PENDING', expiresAt: { not: null, lte: now } },
      take: 50,
    });

    let expired = 0;
    for (const row of due) {
      // The same compare-and-swap as a human decision, so a reviewer deciding
      // at the moment it expires does not have both applied.
      // Read the node's own setting before claiming, so the row records the
      // outcome the gate was configured for rather than a fixed one.
      const input = (await this.prisma.client.nodeRun.findUnique({ where: { id: row.nodeRunId } }))
        ?.resolvedInput as Record<string, unknown> | null;
      const behaviour = timeoutBehaviourSchema.catch('fail').parse(input?.['onTimeout']);

      const claimed = await this.prisma.client.approvalRequest.updateMany({
        // The same compare-and-swap as a human decision, so a reviewer
        // deciding at the moment it expires does not have both applied.
        where: { id: row.id, decision: 'PENDING' },
        data: {
          decision: decisionOnTimeout(behaviour),
          decidedAt: now,
          comment: 'Expired without a decision',
        },
      });
      if (claimed.count === 0) continue;

      await this.resume(row, {
        // `continue` and `fail` both record EXPIRED — nobody decided anything.
        // What separates them is whether the run stops, which is `failRun`.
        // The node still runs under `continue`, so its downstream sees a
        // decision of EXPIRED and can route on it like any other.
        verdict: verdictOnTimeout(behaviour),
        decidedBy: null,
        reviewerName: null,
        decidedAt: now.toISOString(),
        comment: 'Expired without a decision',
        timedOut: true,
        ...(behaviour === 'fail' ? { failRun: true } : {}),
      });
      expired += 1;
    }

    return expired;
  }
}

/**
 * What the node's `decision` output says after a timeout.
 *
 * `fail` never reaches the tool — the run stops — but the field is not
 * optional, so it reports the rejection that a stopped gate amounts to.
 */
function verdictOnTimeout(behaviour: string): ReviewerDecision {
  switch (behaviour) {
    case 'approve':
      return 'APPROVED';
    case 'regenerate':
      return 'REGENERATE';
    default:
      return 'REJECTED';
  }
}

/**
 * The channels the operator chose on a reel-review's review card, read off
 * the decision's free-text `comment` (Task 8/9's phone/dashboard card writes
 * it as JSON — `{ channels: {...} }`). Unparsable or missing is "no channels
 * chosen", never a throw: a malformed comment must not stop the decision
 * that was already recorded from standing up the automation it names.
 */
function channelsFromComment(comment: string | undefined): ReelApprovalChannels {
  if (!comment) return {};
  try {
    const parsed = JSON.parse(comment) as { channels?: ReelApprovalChannels };
    const channels = parsed.channels ?? {};
    // An unknown frequency is dropped rather than trusted — the schedule falls
    // back to the one it always had.
    if (channels.frequency && !REEL_FREQUENCIES.some((option) => option.id === channels.frequency)) delete channels.frequency;
    return channels;
  } catch {
    return {};
  }
}

function toDto(row: {
  id: string;
  workflowRunId: string;
  nodeId: string;
  title: string;
  instructions: string;
  decision: string;
  context: unknown;
  attachments?: unknown;
  kit?: unknown;
  provider: string;
  category?: string | null;
  decidedBy: string | null;
  reviewerName: string | null;
  decidedAt: Date | null;
  comment: string | null;
  expiresAt: Date | null;
  createdAt: Date;
}): ApprovalDto {
  return {
    id: row.id,
    workflowRunId: row.workflowRunId,
    nodeId: row.nodeId,
    title: row.title,
    instructions: row.instructions,
    decision: row.decision as ApprovalDto['decision'],
    provider: row.provider,
    category: row.category ?? null,
    reviewerName: row.reviewerName,
    context: row.context ?? null,
    attachments: Array.isArray(row.attachments) ? row.attachments.filter((id): id is string => typeof id === 'string') : [],
    kit: normaliseUploadKit(row.kit),
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    comment: row.comment,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
