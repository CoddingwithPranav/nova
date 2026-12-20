import { Prisma, type PrismaClient } from '@homelab/db';
import type { Queue, Redis, WorkflowPayload } from '@homelab/queue';
import { toolRegistry } from '@homelab/tool-registry';
import { artifactIdOf, FailureCode, resolveToolManifest, ToolInputError } from '@homelab/tool-sdk';
import {
  normaliseUploadKit,
  resolveLabSettings,
  workflowGraphSchema,
  workflowRunLockKey,
  type NodeRunStatus,
  type WorkflowGraph,
  type WorkflowNode,
} from '@homelab/shared';
import { refusalReason } from '@homelab/gateway-providers';
import {
  BindingResolutionError,
  characterSourceOf,
  frameSourceOf,
  planAdvance,
  resolveNodeInput,
  retryableNodes,
  skippedNodes,
} from '@homelab/workflow-engine';
import { AUTO_RETRY_CODES, AUTO_RETRY_DELAY_MS, AUTO_RETRY_LIMIT } from './auto-retry.js';
import { createLogger } from './logger.js';
import type { Publish } from './publisher.js';

/**
 * The character sheet's tool id. Named here rather than imported: a tool may
 * not be a dependency of the worker's graph logic, and this is the one node
 * whose *identity* the refusal ladder needs — a safety refusal is about the
 * character, and the sheet is where the character is drawn (ADR 0035).
 */
const CHARACTER_SHEET_TOOL = 'apiwrapper.character';

/**
 * The orchestrator turns the engine's decisions into rows.
 *
 * All the graph reasoning lives in @homelab/workflow-engine, which is pure and
 * unit-tested; everything here is persistence. Keeping the split sharp is what
 * lets the parallel and failure semantics be verified without a database
 * (docs/workflow-engine.md).
 *
 * It never executes a tool. It creates Job rows, and the resource scheduler
 * decides when those may run — so a workflow node is scheduled by exactly the
 * same rules as a manual run (ADR 0005).
 */

/** Long enough for one advance, short enough that a crash unblocks quickly. */
const ADVANCE_LOCK_TTL_MS = 30_000;

export interface OrchestratorDeps {
  prisma: PrismaClient;
  redis: Redis;
  workflowQueue: Queue<WorkflowPayload>;
  publish: Publish;
  /**
   * Puts a parked approval in front of a person.
   *
   * Optional, and injected rather than imported, so the orchestrator knows
   * nothing about Discord — a gate is an engine state and where the question
   * is asked is a delivery detail (ADR 0019).
   */
  notifier?: { notify(approvalId: string): Promise<void> } | undefined;
}

export function createOrchestrator({
  prisma,
  redis,
  workflowQueue,
  publish,
  notifier,
}: OrchestratorDeps) {
  const logger = createLogger('orchestrator');

  /**
   * One advance step for one run.
   *
   * Idempotent: it reads the current node states and re-derives the plan, so a
   * duplicated queue message produces an empty plan rather than a second
   * execution. The lock only prevents two passes interleaving, it is not what
   * makes correctness hold.
   */
  async function advance(workflowRunId: string): Promise<void> {
    const token = `${process.pid}-${Date.now()}`;
    const lockKey = workflowRunLockKey(workflowRunId);
    const acquired = await redis.set(lockKey, token, 'PX', ADVANCE_LOCK_TTL_MS, 'NX');

    if (acquired !== 'OK') {
      // Someone else is mid-advance and may not see the change that triggered
      // this message, so ask again shortly rather than dropping it.
      await workflowQueue.add('advance', { workflowRunId }, { delay: 250 });
      return;
    }

    try {
      await advanceLocked(workflowRunId);
    } finally {
      const holder = await redis.get(lockKey).catch(() => null);
      if (holder === token) await redis.del(lockKey).catch(() => undefined);
    }
  }

  async function advanceLocked(workflowRunId: string): Promise<void> {
    const run = await prisma.workflowRun.findUnique({
      where: { id: workflowRunId },
      include: { version: true, nodeRuns: true },
    });
    if (!run) {
      logger.warn('Advance for a run that no longer exists', { workflowRunId });
      return;
    }
    if (run.status === 'COMPLETED' || run.status === 'FAILED' || run.status === 'CANCELLED') {
      return;
    }

    const graph = parseGraph(run.version.graph);
    if (!graph) {
      await failRun(run.id, run.workflowId, 'The saved graph is not valid — re-save the workflow');
      return;
    }

    const states: Record<string, NodeRunStatus> = {};
    const outputs: Record<string, unknown> = {};
    for (const nodeRun of run.nodeRuns) {
      states[nodeRun.nodeId] = nodeRun.status;
      if (nodeRun.status === 'COMPLETED') outputs[nodeRun.nodeId] = nodeRun.output ?? null;
    }

    // A refused source frame is regenerated once before the failure counts
    // (docs/adr/0030). Done here, under the run lock and before the plan, so
    // the reset nodes are planned as PENDING in the same pass.
    const regenerated = await recoverRefusedFrame(run.id, graph, run.nodeRuns);
    for (const nodeId of regenerated) {
      states[nodeId] = 'PENDING';
      delete outputs[nodeId];
    }

    // The same outputs bindings resolve against. Conditional edges read one
    // field off them — the source's `decision` — so a branch and a binding
    // cannot disagree about what a node produced.
    const plan = planAdvance(graph, states, outputs);

    // A scheduled run waits its turn before anything of it happens: past the
    // limit it stays QUEUED, untouched, and `releaseHeldRuns` asks again when
    // a slot frees.
    const starting = run.status === 'QUEUED' && plan.start.length > 0;
    if (starting && !(await claimStart(run))) return;

    // Two reasons to skip, and the run page should say which: collateral of
    // a failure (retryable — "Retry failed nodes" resets these), or the branch
    // a decision did not take (not a fault at all).
    const collateral = new Set(skippedNodes(graph, states));
    for (const nodeId of plan.skip) {
      const toolId = graph.nodes.find((entry) => entry.id === nodeId)?.toolId ?? '';
      await markNode(run.id, nodeId, 'SKIPPED', {
        error: collateral.has(nodeId)
          ? 'An earlier node failed, so this node was not run'
          : 'Not on the branch that was taken',
        ...(toolId ? { toolId } : {}),
      });
      await publish({
        type: 'workflow.node',
        workflowRunId: run.id,
        nodeId,
        toolId,
        status: 'SKIPPED',
      });
    }

    if (starting) {
      await publish({
        type: 'workflow.run',
        workflowRunId: run.id,
        workflowId: run.workflowId,
        status: 'RUNNING',
      });
    }

    let anyFailed = false;
    for (const node of plan.start) {
      const started = await startNode(
        run.id,
        run.priority,
        run.userId,
        node.id,
        graph,
        outputs,
        run.triggerPayload,
      );
      if (!started) anyFailed = true;
    }

    // A node that could not even be prepared changes the picture, so re-derive
    // rather than leaving the run believing it is still progressing.
    if (anyFailed) {
      await workflowQueue.add('advance', { workflowRunId: run.id }, { delay: 50 });
      return;
    }

    await settleIfDone(run.id, run.workflowId, graph);
  }

  /**
   * Writes node state onto a node's job and says so in its events.
   *
   * Only the node state survives: the submission bookkeeping (a finished
   * gateway job id) must go, or the re-run would resume the very render whose
   * output was refused (ADR 0023's resume is right everywhere else).
   */
  async function noteOnJob(
    workflowRunId: string,
    nodeId: string,
    state: Record<string, unknown>,
    message: string,
  ): Promise<void> {
    const job = await prisma.job.findFirst({
      where: { nodeRun: { workflowRunId, nodeId } },
      select: { id: true, checkpoint: true },
    });
    if (!job) return;
    const previous =
      job.checkpoint && typeof job.checkpoint === 'object' && !Array.isArray(job.checkpoint)
        ? (job.checkpoint as Record<string, unknown>)
        : {};
    const nodeState =
      previous['nodeState'] && typeof previous['nodeState'] === 'object' ? (previous['nodeState'] as Record<string, unknown>) : {};
    await prisma.job.update({
      where: { id: job.id },
      data: {
        checkpoint: { nodeState: { ...nodeState, ...state } } as Prisma.InputJsonValue,
        events: { create: { level: 'WARN', message } },
      },
    });
  }

  /**
   * A refused scene recovers in two rungs — a new frame, then new wording —
   * and which rung does what depends on *why* the filter refused.
   *
   * **Rung 1, a new frame.** A generator refusing an image-to-video request is
   * usually refusing the frame it was given, so rewriting the words changes
   * nothing: on one run the same scene was refused seven times because scene
   * 3's last frame had come out resembling a Disney character. The frame's
   * producer — followed back through the frame extraction by `frameSourceOf`
   * — is reset with `redesign` in its job's checkpoint, together with
   * everything between it and the refused node.
   *
   * For a **safety** refusal the same rung does two things differently, both
   * learned from a live failure: it sets `unsafe` as well, so the generator
   * prepends `SAFETY_REDESIGN_HINT` instead of "keep the reference character
   * exactly as shown" — which is what made the recovery futile, a new frame
   * of the same refused character refused again in 2m36s — and it walks one
   * hop further to the character *sheet* and redraws that too, because a face
   * the filter refuses is refused in every later episode as well.
   *
   * **Rung 2, new wording.** If the new frame is refused too, the words are
   * what is left: the refused node alone is reset with `rewriteAfterFrame`,
   * which is the only thing that lets an image-to-video node rewrite its
   * prompt (`maxRewrites` is 0 for one otherwise). Before this rung existed a
   * refused scene sent a byte-identical prompt on all three of its attempts.
   *
   * **Rung 3** is the failure. Both keys are on the row, so nothing fires and
   * the node's own message says both rungs were tried.
   *
   * Returns the node ids put back to PENDING, so the caller's picture of the
   * run matches the rows.
   */
  async function recoverRefusedFrame(
    workflowRunId: string,
    graph: WorkflowGraph,
    nodeRuns: readonly { nodeId: string; status: NodeRunStatus; errorCode: string | null; error: string | null; metadata: unknown }[],
  ): Promise<string[]> {
    const isGenerator = (toolId: string) => {
      const tool = toolRegistry.get(toolId);
      return tool ? resolveToolManifest(tool).resources.pool === 'api-wrapper' : false;
    };
    const isCharacterSheet = (toolId: string) => toolId === CHARACTER_SHEET_TOOL;
    const metadataOf = (value: unknown) =>
      (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
    const refused = nodeRuns.filter(
      (nodeRun) =>
        nodeRun.status === 'FAILED' &&
        nodeRun.errorCode === FailureCode.CONTENT_REFUSED &&
        !('wordingRewritten' in metadataOf(nodeRun.metadata)),
    );
    const reset = new Set<string>();
    for (const nodeRun of refused) {
      const label = (id: string) => graph.nodes.find((node) => node.id === id)?.label ?? id;
      const metadata = metadataOf(nodeRun.metadata);
      // The verdict is on the row, so the reason needs no plumbing through
      // the processor to reach here.
      const reason = refusalReason(nodeRun.error);
      const rung = 'frameRegenerated' in metadata ? 2 : 1;

      // Rung 2: the frame has already been tried and refused. Only the
      // refused node comes back, allowed one rewrite of its own wording.
      if (rung === 2) {
        await prisma.nodeRun.update({
          where: { workflowRunId_nodeId: { workflowRunId, nodeId: nodeRun.nodeId } },
          data: {
            metadata: { ...metadata, wordingRewritten: { reason, at: new Date().toISOString() } } as Prisma.InputJsonValue,
          },
        });
        const states: Record<string, NodeRunStatus> = Object.fromEntries(nodeRuns.map((entry) => [entry.nodeId, entry.status]));
        for (const entry of nodeRuns) if (entry.nodeId !== nodeRun.nodeId && entry.status === 'FAILED') states[entry.nodeId] = 'COMPLETED';
        for (const id of retryableNodes(graph, states)) reset.add(id);
        await noteOnJob(
          workflowRunId,
          nodeRun.nodeId,
          { rewriteAfterFrame: true, reason },
          `"${label(nodeRun.nodeId)}" was refused again with a new frame, so the wording is what is left — rewriting the prompt${reason === 'safety' ? ' to describe every character as plainly adult' : ''} and trying once more`,
        );
        logger.warn('Rewriting the wording of a refused scene', { workflowRunId, refused: nodeRun.nodeId, reason });
        continue;
      }

      const chain = frameSourceOf(graph, nodeRun.nodeId, isGenerator);
      if (!chain) continue;
      const [generator] = chain;
      // A safety refusal is about the character, so the sheet that fixes the
      // character is redrawn too — otherwise every later episode is refused
      // for the same reason.
      const sheet = reason === 'safety' ? characterSourceOf(graph, generator!, isCharacterSheet) : null;
      const full = sheet ? [sheet, ...chain] : chain;

      // Marked first: if anything below fails, the next advance must not try again.
      await prisma.nodeRun.update({
        where: { workflowRunId_nodeId: { workflowRunId, nodeId: nodeRun.nodeId } },
        data: {
          metadata: {
            ...metadata,
            frameRegenerated: { regenerated: generator, at: new Date().toISOString(), reason, ...(sheet ? { sheet } : {}) },
          } as Prisma.InputJsonValue,
        },
      });

      // The chain, plus whatever was skipped as its collateral — the same set
      // "Retry failed nodes" would reset, restricted to this refusal's chain.
      const states: Record<string, NodeRunStatus> = Object.fromEntries(nodeRuns.map((entry) => [entry.nodeId, entry.status]));
      for (const id of full) states[id] = 'FAILED';
      for (const entry of nodeRuns) if (!full.includes(entry.nodeId) && entry.status === 'FAILED') states[entry.nodeId] = 'COMPLETED';
      for (const id of retryableNodes(graph, states)) reset.add(id);

      const instruction = reason === 'safety' ? 'an instruction to draw every character as plainly adult' : 'an originality instruction';
      await noteOnJob(
        workflowRunId,
        generator!,
        { redesign: true, ...(reason === 'safety' ? { unsafe: true } : {}) },
        `"${label(nodeRun.nodeId)}" was refused for the frame this node produced — rendering it again with ${instruction}${sheet ? `, after redrawing "${label(sheet)}"` : ''}, then trying "${label(nodeRun.nodeId)}" once more`,
      );
      // The sheet reads the same flags: its own redraw must change the face,
      // not preserve it, and it will only draw at all if something says so.
      if (sheet) {
        await noteOnJob(
          workflowRunId,
          sheet,
          { redesign: true, unsafe: true },
          `"${label(nodeRun.nodeId)}" was refused under a safety policy, so this sheet is redrawn — the character is what the filter read, not the scene around it`,
        );
      }
      logger.warn('Regenerating the source of a refused frame', { workflowRunId, refused: nodeRun.nodeId, chain: full, reason });
    }

    if (reset.size === 0) return [];
    const ids = [...reset];
    await prisma.nodeRun.updateMany({
      where: { workflowRunId, nodeId: { in: ids } },
      data: { status: 'PENDING', error: null, errorCode: null, remediation: null, output: Prisma.DbNull, startedAt: null, finishedAt: null, durationMs: null },
    });
    for (const nodeId of ids) {
      await publish({
        type: 'workflow.node',
        workflowRunId,
        nodeId,
        toolId: graph.nodes.find((node) => node.id === nodeId)?.toolId ?? '',
        status: 'PENDING',
      });
    }
    return ids;
  }

  /**
   * Prepares one node and hands it to the queue as an ordinary job.
   *
   * Returns false when the node could not be prepared at all — a binding that
   * does not resolve, or input the tool rejects. Those are failures of the
   * graph rather than of the tool, so they are recorded against the node
   * without ever creating a job.
   */
  async function startNode(
    workflowRunId: string,
    priority: number,
    userId: string | null,
    nodeId: string,
    graph: WorkflowGraph,
    outputs: Record<string, unknown>,
    triggerPayload: unknown,
  ): Promise<boolean> {
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (!node) return true;

    const tool = toolRegistry.get(node.toolId);
    if (!tool) {
      await markNode(workflowRunId, nodeId, 'FAILED', {
        error: `Tool "${node.toolId}" is not registered`,
        toolId: node.toolId,
      });
      return false;
    }

    let input: unknown;
    try {
      const resolved = resolveNodeInput(node, outputs);

      // A trigger node is handed whatever started the run. This is input
      // resolution, not a second execution path: the node still becomes an
      // ordinary Job and still runs through the worker unchanged (ADR 0005).
      //
      // It lands in `Job.input`, which is why "what did the webhook actually
      // send" is answerable from the job detail page and why re-running that
      // job replays it.
      const trigger = resolveToolManifest(tool).trigger;
      const withPayload = trigger
        ? { ...resolved, [trigger.payloadField]: triggerPayload ?? null }
        : resolved;

      // Validated here as well as in the worker: catching it now attributes the
      // error to the graph, where the operator can actually fix it.
      input = toolRegistry.validateInput(node.toolId, withPayload);
    } catch (error) {
      const message =
        error instanceof BindingResolutionError || error instanceof ToolInputError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);

      await markNode(workflowRunId, nodeId, 'FAILED', { error: message, toolId: node.toolId });
      await publish({
        type: 'workflow.node',
        workflowRunId,
        nodeId,
        toolId: node.toolId,
        status: 'FAILED',
        error: message,
      });
      return false;
    }

    const manifest = resolveToolManifest(tool);
    // `waitForApproval: false` posts the message and carries on — for
    // checking that the bot reaches the channel without holding a real run
    // open. A gate that does not wait is not a gate, so it is opt-in.
    const waits = (input as { waitForApproval?: unknown })?.waitForApproval !== false;
    const parked = manifest.approval && waits && !hasDecision(input);

    const nodeRun = await prisma.nodeRun.upsert({
      where: { workflowRunId_nodeId: { workflowRunId, nodeId } },
      create: {
        workflowRunId,
        nodeId,
        toolId: node.toolId,
        status: parked ? 'WAITING' : 'QUEUED',
        resolvedInput: input as Prisma.InputJsonValue,
        attempts: 1,
      },
      update: {
        status: parked ? 'WAITING' : 'QUEUED',
        toolId: node.toolId,
        resolvedInput: input as Prisma.InputJsonValue,
        attempts: { increment: 1 },
        error: null,
      },
    });

    // What reaches a review gate or a publisher is the run's deliverable —
    // the stitched cartoon, not the four scenes it was cut from. Marked on
    // the artifact so the Files page can show the finals on their own, and
    // handed to the approval so the reviewer sees what they are approving.
    const deliverables =
      manifest.approval || manifest.social?.role === 'publish'
        ? await existingArtifacts(deliverablesOf(node, graph, outputs, input))
        : [];
    if (deliverables.length > 0) await markFinalArtifacts(workflowRunId, nodeId, deliverables);

    /**
     * An approval gate parks the run instead of enqueueing it.
     *
     * No job, no queue entry, no resource reservation — which is the whole
     * reason this is an engine state rather than a tool that blocks. The run
     * stays RUNNING because it genuinely has not finished; `waitingNodes` is
     * what tells an operator it is on them (ADR 0016).
     */
    if (parked) {
      await parkForApproval(workflowRunId, nodeRun.id, node, input, priority, userId, deliverables);
      if (isSinkGate(graph, node.id)) {
        await deliverSinkGate(workflowRunId, nodeRun.id, node);
        return true;
      }
      await publish({
        type: 'workflow.node',
        workflowRunId,
        nodeId,
        toolId: node.toolId,
        status: 'WAITING',
      });
      return true;
    }

    // The node's execution is an ordinary Job, so it inherits queueing,
    // resource admission, cancellation, progress, artifacts and history.
    //
    // One Job spans the node's whole life (`nodeRunId` is unique), so a node
    // being re-run — "Retry failed nodes" put it back to PENDING — reuses
    // its Job: back to QUEUED with the freshly resolved input, its events
    // kept, exactly as the processor's own retry does. Only a settled Job is
    // reused; anything else is a bug the unique constraint should surface.
    const existing = await prisma.job.findUnique({
      where: { nodeRunId: nodeRun.id },
      select: { id: true, status: true },
    });
    if (existing && !['FAILED', 'CANCELLED', 'COMPLETED'].includes(existing.status)) {
      logger.warn('Node already has a live job; not starting it again', {
        workflowRunId,
        nodeId,
        jobId: existing.id,
        status: existing.status,
      });
      return true;
    }
    const job = existing
      ? await prisma.job.update({
          where: { id: existing.id },
          data: {
            status: 'QUEUED',
            input: input as Prisma.InputJsonValue,
            priority,
            progress: 0,
            error: null,
            errorCode: null,
            remediation: null,
            blockedReason: null,
            scheduledFor: startAfter(node),
            startedAt: null,
            finishedAt: null,
            // A fresh retry budget: the operator asked for another go, and
            // the automatic retries are per go. The NodeRun's own `attempts`
            // keeps the whole count.
            attempts: 0,
            outageSince: null,
            events: {
              create: {
                level: 'INFO',
                message: `Re-queued as node "${node.label ?? nodeId}" — retrying the failed nodes of this run`,
                progress: 0,
              },
            },
          },
        })
      : await prisma.job.create({
          data: {
            toolId: node.toolId,
            input: input as Prisma.InputJsonValue,
            priority,
            userId,
            nodeRunId: nodeRun.id,
            scheduledFor: startAfter(node),
            events: {
              create: {
                level: 'INFO',
                message: startAfter(node)
                  ? `Queued as node "${node.label ?? nodeId}" — held ${node.startDelayMinutes} min before admission`
                  : `Queued as node "${node.label ?? nodeId}"`,
                progress: 0,
              },
            },
          },
        });

    await publish({
      type: 'workflow.node',
      workflowRunId,
      nodeId,
      toolId: node.toolId,
      status: 'QUEUED',
      jobId: job.id,
    });
    return true;
  }

  /**
   * Creates the request a person will act on.
   *
   * `upsert` on the unique `nodeRunId`, because advancing a run twice — which
   * the orchestrator is explicitly allowed to do, since `planAdvance` is
   * idempotent — must not produce two requests for the same gate. An existing
   * *decided* request is left alone: re-parking one that has already been
   * approved would ask the reviewer the same question again.
   */
  /** The ids among these that name an artifact row — never fails the run. */
  async function existingArtifacts(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    try {
      const rows = await prisma.artifact.findMany({ where: { id: { in: ids } }, select: { id: true } });
      const known = new Set(rows.map((row) => row.id));
      return ids.filter((id) => known.has(id));
    } catch {
      return [];
    }
  }

  /**
   * Stamps `metadata.final` on the run's deliverables. Idempotent, and never
   * allowed to fail the run: the mark is for the Files page, and a run that
   * produced its deliverable has succeeded whether or not the shelf label
   * got written.
   */
  async function markFinalArtifacts(workflowRunId: string, nodeId: string, ids: string[]): Promise<void> {
    try {
      const run = await prisma.workflowRun.findUnique({
        where: { id: workflowRunId },
        select: { workflowId: true, workflow: { select: { name: true } } },
      });
      const rows = await prisma.artifact.findMany({ where: { id: { in: ids } }, select: { id: true, metadata: true } });
      for (const row of rows) {
        const metadata = (row.metadata ?? {}) as Record<string, unknown>;
        await prisma.artifact.update({
          where: { id: row.id },
          data: {
            metadata: {
              ...metadata,
              final: true,
              finalOf: {
                workflowRunId,
                workflowId: run?.workflowId ?? null,
                workflowName: run?.workflow.name ?? null,
                nodeId,
                at: new Date().toISOString(),
              },
            } as Prisma.InputJsonValue,
          },
        });
      }
    } catch (error) {
      logger.warn('Could not mark the final artifacts', { workflowRunId, nodeId, error: (error as Error).message });
    }
  }

  async function parkForApproval(
    workflowRunId: string,
    nodeRunId: string,
    node: WorkflowNode,
    input: unknown,
    priority: number,
    userId: string | null,
    attachments: string[] = [],
  ): Promise<void> {
    const fields = (input ?? {}) as Record<string, unknown>;
    const hours = Number(fields['timeoutHours'] ?? 0);
    // The kit's files are what the person will post, so the card shows them
    // beside the words — and, being attachments, the intermediate sweeper
    // keeps them (ADR 0027).
    const kit = normaliseUploadKit(fields['uploadKit']);
    const shown = [...new Set([...attachments, ...kit.flatMap((entry) => entry.files ?? [])])];

    await prisma.approvalRequest.upsert({
      where: { nodeRunId },
      create: {
        nodeRunId,
        workflowRunId,
        nodeId: node.id,
        title: String(fields['title'] ?? node.label ?? 'Approval required'),
        instructions: String(fields['instructions'] ?? ''),
        context: (fields['context'] ?? null) as Prisma.InputJsonValue,
        attachments: shown as Prisma.InputJsonValue,
        ...(kit.length > 0 ? { kit: kit as Prisma.InputJsonValue } : {}),
        // The phone lists every pending review; `mobile` is what puts this
        // one first there. Discord is written by the notifier once the
        // message is actually posted — until then it waits in the dashboard.
        provider: fields['provider'] === 'mobile' ? 'mobile' : 'dashboard',
        // What it is about — an automated topic — so the phone can group reviews.
        ...(typeof fields['category'] === 'string' && fields['category'].trim() ? { category: fields['category'].trim().slice(0, 120) } : {}),
        // Zero waits indefinitely; anything else gets a deadline the dispatcher
        // sweeps, so a scheduled workflow cannot accumulate one stuck run per
        // firing forever.
        expiresAt: hours > 0 ? new Date(Date.now() + hours * 3_600_000) : null,
      },
      update: {},
    });

    /**
     * The Job row exists from the moment the node is parked.
     *
     * Before this a waiting approval had no Job at all and was invisible on
     * the Jobs page — the queue could not show the one state an operator most
     * needs to act on. It is **never enqueued** while WAITING, so it holds no
     * worker slot and no resource reservation and ADR 0016's actual argument
     * is untouched; the admission loop scans QUEUED and the orphan sweep scans
     * RUNNING/RESERVED, so neither sees it.
     *
     * `upsert` for the same reason the request above is: advancing twice must
     * not produce two jobs, and `nodeRunId` is unique. When the decision
     * arrives this same row becomes QUEUED, so one Job spans the node's whole
     * life (ADR 0019).
     */
    const job = await prisma.job.upsert({
      where: { nodeRunId },
      create: {
        toolId: node.toolId,
        input: (input ?? {}) as Prisma.InputJsonValue,
        priority,
        userId,
        nodeRunId,
        status: 'WAITING',
        blockedReason: 'Waiting for a reviewer',
        events: {
          create: {
            level: 'INFO',
            message: `Waiting for review of "${node.label ?? node.id}"`,
            progress: 0,
          },
        },
      },
      update: {},
    });

    await publish({
      type: 'job.status',
      jobId: job.id,
      toolId: node.toolId,
      status: 'WAITING',
      workflowRunId,
      nodeId: node.id,
    });

    // Delivering the question is a side effect, and deliberately the last one:
    // the row and the job are already written, so a Discord failure leaves a
    // gate that is still resolvable in the dashboard rather than a run that
    // died because a chat message could not be sent. The notifier never
    // throws, but this is guarded anyway — parking must not depend on it.
    if (notifier) {
      const request = await prisma.approvalRequest.findUnique({ where: { nodeRunId } });
      if (request) {
        await notifier.notify(request.id).catch(() => undefined);
      }
    }
  }

  /**
   * Moves a QUEUED run to RUNNING. No run is held for a limit any more
   * (operator, 2026-10-31: no constraints); scheduled and started runs alike
   * go at once.
   */
  async function claimStart(run: { id: string; trigger: string; startedAt: Date | null }): Promise<boolean> {
    const startedAt = run.startedAt ?? new Date();
    await prisma.workflowRun.update({ where: { id: run.id }, data: { status: 'RUNNING', startedAt } });
    return true;
  }

  /**
   * Asks the held scheduled runs to start, oldest first within priority, as
   * many as there are free slots. Called when a run settles and from the
   * leader's sweep — the sweep is what survives a restart.
   */
  async function releaseHeldRuns(): Promise<number> {
    // Runs held under the scheduled-run limit before it was removed start now.
    const held = await prisma.workflowRun.findMany({
      where: { status: 'QUEUED', trigger: 'SCHEDULE' },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
      select: { id: true },
    });
    for (const run of held) await workflowQueue.add('advance', { workflowRunId: run.id });
    return held.length;
  }

  /**
   * The phone is a run's last stop: a review gate with nothing after it is
   * *delivered*, not waited on (operator, 2026-10-07). The request stays
   * PENDING on the phone and every decision is still recorded on it — the
   * API writes it onto this node's output — but the run is finished, so a
   * pile of unreviewed videos is not a pile of "running" automations.
   */
  async function deliverSinkGate(workflowRunId: string, nodeRunId: string, node: WorkflowNode): Promise<void> {
    const request = await prisma.approvalRequest.findUnique({ where: { nodeRunId }, select: { id: true } });
    const output = { delivered: true, approvalId: request?.id ?? null };
    const now = new Date();
    const moved = await prisma.nodeRun.updateMany({
      where: { id: nodeRunId, status: 'WAITING' },
      data: { status: 'COMPLETED', output: output as Prisma.InputJsonValue, finishedAt: now, error: null },
    });
    if (moved.count === 0) return;
    const job = await prisma.job.findUnique({ where: { nodeRunId }, select: { id: true, status: true } });
    if (job?.status === 'WAITING') {
      await prisma.job.update({
        where: { id: job.id },
        data: {
          status: 'COMPLETED',
          output: output as Prisma.InputJsonValue,
          progress: 100,
          blockedReason: null,
          finishedAt: now,
          events: { create: { level: 'INFO', message: 'Delivered for review — nothing runs after it, so the run is complete', progress: 100 } },
        },
      });
      await publish({ type: 'job.status', jobId: job.id, toolId: node.toolId, status: 'COMPLETED', workflowRunId, nodeId: node.id });
    }
    await publish({ type: 'workflow.node', workflowRunId, nodeId: node.id, toolId: node.toolId, status: 'COMPLETED' });
  }

  /**
   * The leader's sweep: runs parked at a final review before delivery
   * existed are delivered and settled, and held scheduled runs are asked
   * to start. Idempotent.
   */
  async function sweep(): Promise<{ delivered: number; released: number }> {
    const waiting = await prisma.nodeRun.findMany({
      where: { status: 'WAITING', run: { status: 'RUNNING' } },
      select: { id: true, nodeId: true, toolId: true, workflowRunId: true, run: { select: { version: { select: { graph: true } } } } },
      take: 200,
    });
    let delivered = 0;
    const touched = new Set<string>();
    for (const nodeRun of waiting) {
      const graph = parseGraph(nodeRun.run.version.graph);
      const node = graph?.nodes.find((entry) => entry.id === nodeRun.nodeId);
      if (!graph || !node || !isSinkGate(graph, node.id)) continue;
      const tool = toolRegistry.get(node.toolId);
      if (!tool || !resolveToolManifest(tool).approval) continue;
      await deliverSinkGate(nodeRun.workflowRunId, nodeRun.id, node);
      touched.add(nodeRun.workflowRunId);
      delivered += 1;
    }
    for (const workflowRunId of touched) await workflowQueue.add('advance', { workflowRunId });
    const released = await releaseHeldRuns();
    return { delivered, released };
  }

  /** Folds the node states into the run's status once nothing is left running. */
  async function settleIfDone(
    workflowRunId: string,
    workflowId: string,
    graph: WorkflowGraph,
  ): Promise<void> {
    const nodeRuns = await prisma.nodeRun.findMany({ where: { workflowRunId } });
    const states: Record<string, NodeRunStatus> = {};
    const outputs: Record<string, unknown> = {};
    for (const nodeRun of nodeRuns) {
      states[nodeRun.nodeId] = nodeRun.status;
      if (nodeRun.status === 'COMPLETED') outputs[nodeRun.nodeId] = nodeRun.output ?? null;
    }

    // Outputs matter here too: a run whose only remaining nodes are on a
    // branch that was not taken has settled, and without them it would look
    // like it is still running forever.
    const status = planAdvance(graph, states, outputs).runStatus;
    if (status === 'RUNNING') return;

    const firstError = nodeRuns.find((nodeRun) => nodeRun.status === 'FAILED')?.error ?? null;

    // A run whose every failure was transient re-runs itself, once (ADR 0034).
    // Stamped on the row rather than held in a timer: the fault being waited
    // out is very often a restart of this very process.
    const autoRetryAt = status === 'FAILED' ? await autoRetryDue(workflowRunId, nodeRuns) : null;

    await prisma.workflowRun.update({
      where: { id: workflowRunId },
      data: {
        status,
        finishedAt: new Date(),
        error: status === 'FAILED' ? firstError : null,
        ...(autoRetryAt ? { autoRetryAt } : {}),
      },
    });
    await publish({
      type: 'workflow.run',
      workflowRunId,
      workflowId,
      status,
      error: status === 'FAILED' ? firstError : null,
    });

    logger.info('Run settled', { workflowRunId, status });

    // A slot may have freed for a held scheduled run.
    await releaseHeldRuns().catch((error: unknown) => {
      logger.warn('Could not release held scheduled runs', { error: String(error) });
    });
  }

  /**
   * When this failed run should re-run its own failed nodes, or null.
   *
   * Null unless every failed node failed for a reason that was never the
   * work's fault, and the run has re-run itself fewer than `AUTO_RETRY_LIMIT`
   * times: `autoRetries` is counted here and never reset, so a broken
   * workflow cannot loop however many times it fails.
   */
  async function autoRetryDue(
    workflowRunId: string,
    nodeRuns: readonly { nodeId: string; toolId: string; status: NodeRunStatus; errorCode: string | null }[],
  ): Promise<Date | null> {
    const failed = nodeRuns.filter((nodeRun) => nodeRun.status === 'FAILED');
    if (failed.length === 0) return null;

    const everyOneTransient = failed.every((nodeRun) => {
      const code = nodeRun.errorCode ?? '';
      if (code === 'TIMEOUT') {
        // A media generation that ran out of time may have spent the quota.
        const tool = toolRegistry.get(nodeRun.toolId);
        return tool ? resolveToolManifest(tool).idempotent : false;
      }
      return AUTO_RETRY_CODES.includes(code);
    });
    if (!everyOneTransient) return null;

    // Claimed on the run's own row, in the same write that counts it, so two
    // advances settling the same run cannot both schedule one. The count is
    // never reset, which is what bounds it.
    const claimed = await prisma.workflowRun.updateMany({
      where: { id: workflowRunId, autoRetries: { lt: AUTO_RETRY_LIMIT } },
      data: { autoRetriedAt: new Date(), autoRetries: { increment: 1 } },
    });
    if (claimed.count === 0) return null;

    logger.info('Scheduling an automatic re-run', { workflowRunId, nodes: failed.length, inMinutes: AUTO_RETRY_DELAY_MS / 60_000 });
    return new Date(Date.now() + AUTO_RETRY_DELAY_MS);
  }

  async function markNode(
    workflowRunId: string,
    nodeId: string,
    status: NodeRunStatus,
    data: { error?: string; output?: unknown; toolId?: string } = {},
  ): Promise<void> {
    // The row usually exists and knows its own tool. It does not for a node
    // being marked SKIPPED, which is created here for the first time — and
    // that path used to write the literal string "unknown", so every skipped
    // node rendered in the run view as an unregistered tool. The caller has
    // the graph, so it can say.
    const graphNodeToolId =
      (
        await prisma.nodeRun.findUnique({
          where: { workflowRunId_nodeId: { workflowRunId, nodeId } },
          select: { toolId: true },
        })
      )?.toolId ??
      data.toolId ??
      'unknown';

    await prisma.nodeRun.upsert({
      where: { workflowRunId_nodeId: { workflowRunId, nodeId } },
      create: {
        workflowRunId,
        nodeId,
        toolId: graphNodeToolId,
        status,
        error: data.error ?? null,
        finishedAt: new Date(),
      },
      update: {
        status,
        error: data.error ?? null,
        ...(data.output !== undefined
          ? { output: (data.output ?? Prisma.DbNull) as Prisma.InputJsonValue }
          : {}),
        finishedAt: new Date(),
      },
    });
  }

  async function failRun(
    workflowRunId: string,
    workflowId: string,
    error: string,
  ): Promise<void> {
    await prisma.workflowRun.update({
      where: { id: workflowRunId },
      data: { status: 'FAILED', error, finishedAt: new Date() },
    });
    await publish({ type: 'workflow.run', workflowRunId, workflowId, status: 'FAILED', error });
  }

  return {
    advance,
    sweep,
    claimStart,
    releaseHeldRuns,
    /** BullMQ processor for the workflow queue. */
    processor: async (job: { data: WorkflowPayload }): Promise<void> => {
      await advance(job.data.workflowRunId);
    },
  };
}

/**
 * When the node's Job may be admitted: now, unless the node asks to be held.
 *
 * A social publisher ignores the node's own delay: when and in what order a
 * post goes out is Settings → Publishing's alone (ADR 0026), and two sources
 * of timing disagreeing is how a run posted Instagram before Facebook. Saved
 * graphs that still carry a delay on a publisher stay valid.
 */
export function startAfter(
  node: { startDelayMinutes?: number | undefined; toolId?: string },
  now = new Date(),
  isPublisher: (toolId: string) => boolean = (toolId) => toolRegistry.get(toolId)?.social?.role === 'publish',
): Date | null {
  if (node.toolId && isPublisher(node.toolId)) return null;
  const minutes = node.startDelayMinutes ?? 0;
  return minutes > 0 ? new Date(now.getTime() + minutes * 60_000) : null;
}

/**
 * A gate with no edge leaving it: nothing in the graph waits on its decision,
 * so reaching it is the run's end (the phone review of every content
 * automation). A gate whose decision routes the graph is not one.
 */
export function isSinkGate(graph: Pick<WorkflowGraph, 'edges'>, nodeId: string): boolean {
  return !graph.edges.some((edge) => edge.source === nodeId);
}

function parseGraph(raw: unknown): WorkflowGraph | null {
  const parsed = workflowGraphSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Whether this node run already carries a decision.
 *
 * The difference between parking a gate and resuming it. The API writes the
 * outcome into the node's resolved input and re-advances the run; without this
 * check the orchestrator would see `approval: true` again and park the very
 * node it was asked to resume.
 */
function hasDecision(input: unknown): boolean {
  if (input === null || typeof input !== 'object') return false;
  const decision = (input as { decision?: unknown }).decision;
  return decision !== null && typeof decision === 'object';
}

/**
 * The artifacts a gate or publisher is about: any file bound into its own
 * input, plus everything the nodes directly upstream of it produced. The
 * second half is what makes it work for the shipped templates, whose review
 * node names nothing itself — the stitched video and the thumbnail are its
 * parents, and the scenes they were cut from are not.
 *
 * Only object-shaped references count (`{artifactId}`, `{id}`, a file output).
 * A bare id is a valid reference in a saved graph, but here every string in
 * an output would qualify — a title, a prompt — so the candidates are
 * checked against the artifact table by the caller.
 */
export function deliverablesOf(
  node: WorkflowNode,
  graph: WorkflowGraph,
  outputs: Record<string, unknown>,
  input: unknown,
): string[] {
  const ids = new Set<string>();
  const collect = (value: unknown) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item && typeof item === 'object') {
        const id = artifactIdOf(item);
        if (id) ids.add(id);
      }
    }
  };
  for (const value of Object.values((input ?? {}) as Record<string, unknown>)) collect(value);
  for (const edge of graph.edges) {
    if (edge.target !== node.id) continue;
    const output = outputs[edge.source];
    if (!output || typeof output !== 'object') continue;
    for (const value of Object.values(output as Record<string, unknown>)) collect(value);
  }
  return [...ids];
}
