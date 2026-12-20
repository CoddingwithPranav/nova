import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, type NodeRun, type PrismaClient } from '@homelab/db';
import {
  EMPTY_GRAPH,
  PURGE_BATCH_SIZE,
  TERMINAL_RUN_STATUSES,
  cutoffFor,
  isTerminalRunStatus,
  workflowGraphSchema,
  type BulkDeleteResult,
  type ListRunsQuery,
  type NodeRunDto,
  type PurgePreview,
  type PurgeResult,
  type PurgeRunsInput,
  type WorkflowGraph,
  type WorkflowRunDto,
} from '@homelab/shared';
import { retryableNodes, withMissingProducers } from '@homelab/workflow-engine';
import { ArtifactsService } from '../artifacts/artifacts.service.js';
import { fileRefsIn } from '../artifacts/intermediates.js';
import { deleteJobsDetachingArtifacts } from '../common/job-deletion.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { QueueService } from '../queue/queue.service.js';
import { EventsService } from '../events/events.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { PublishingUsageService } from '../settings/publishing-usage.service.js';

/**
 * Execution history.
 *
 * A run is the immutable record of one execution: which version ran, what each
 * node received and produced, how long it took, and why it stopped. That is
 * what makes a failure reproducible a week later (§10).
 */
@Injectable()
export class RunsService {
  private readonly logger = new Logger(RunsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly events: EventsService,
    private readonly artifacts: ArtifactsService,
    private readonly publishing: PublishingUsageService,
    private readonly jobs: JobsService,
  ) {}

  private get db(): PrismaClient {
    return this.prisma.client;
  }

  /**
   * What this run's publishers would meet right now — the warning on an
   * approval card, before the decision that sends them (ADR 0026). Publishers
   * that have already finished or been skipped are left out.
   */
  async publishingPreview(id: string) {
    const run = await this.db.workflowRun.findUnique({
      where: { id },
      include: { version: { select: { graph: true } }, nodeRuns: { select: { nodeId: true, status: true } } },
    });
    if (!run) throw new NotFoundException(`Run ${id} not found`);
    const parsed = workflowGraphSchema.safeParse(run.version.graph);
    if (!parsed.success) return [];
    const done = new Set(
      run.nodeRuns.filter((node) => ['COMPLETED', 'FAILED', 'CANCELLED', 'SKIPPED'].includes(node.status)).map((node) => node.nodeId),
    );
    const preview = await this.publishing.preview(parsed.data);
    return preview.filter((entry) => !done.has(entry.nodeId));
  }

  async list(query: ListRunsQuery): Promise<{ runs: WorkflowRunDto[]; nextCursor: string | null }> {
    const rows = await this.db.workflowRun.findMany({
      where: {
        ...(query.workflowId ? { workflowId: query.workflowId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: query.take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      include: { workflow: true, version: true, nodeRuns: true },
    });

    const hasMore = rows.length > query.take;
    const page = hasMore ? rows.slice(0, query.take) : rows;

    return {
      runs: page.map((row) => toRunDto(row, { includeGraph: false })),
      nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async findOne(id: string): Promise<WorkflowRunDto> {
    const run = await this.db.workflowRun.findUnique({
      where: { id },
      include: {
        workflow: true,
        version: true,
        nodeRuns: { orderBy: { queuedAt: 'asc' }, include: { job: true } },
      },
    });
    if (!run) throw new NotFoundException(`Run ${id} not found`);
    return toRunDto(run, { includeGraph: true });
  }

  /**
   * Cancels a run and everything still moving inside it.
   *
   * Queued nodes are cancelled outright; running ones get the cancel flag,
   * which the worker honours through the tool's abort signal and which
   * releases their resource reservation. Nodes that never started become
   * CANCELLED rather than staying PENDING, so the run settles (§24).
   */
  async cancel(id: string): Promise<WorkflowRunDto> {
    const run = await this.db.workflowRun.findUnique({
      where: { id },
      include: { nodeRuns: { include: { job: true } } },
    });
    if (!run) throw new NotFoundException(`Run ${id} not found`);
    if (isTerminalRunStatus(run.status)) {
      throw new BadRequestException(`Run ${id} is already ${run.status}`);
    }

    const now = new Date();

    for (const nodeRun of run.nodeRuns) {
      const job = nodeRun.job;
      if (!job || job.status === 'COMPLETED' || job.status === 'FAILED') continue;

      const removed = await this.queue.removeIfWaiting(job.id);
      await this.queue.requestCancel(job.id);

      if (removed || job.status === 'QUEUED' || job.status === 'RESERVED') {
        // No worker will ever pick this up, so nothing else would release it.
        await this.queue.releaseResources(job.id);
        await this.db.job.update({
          where: { id: job.id },
          data: {
            status: 'CANCELLED',
            finishedAt: now,
            blockedReason: null,
            events: { create: { level: 'WARN', message: 'Workflow run cancelled' } },
          },
        });
      }
    }

    await this.db.nodeRun.updateMany({
      where: {
        workflowRunId: id,
        status: { in: ['PENDING', 'QUEUED', 'RESERVED', 'RUNNING'] },
      },
      data: { status: 'CANCELLED', error: 'Workflow run cancelled', finishedAt: now },
    });

    await this.db.workflowRun.update({
      where: { id },
      data: { status: 'CANCELLED', finishedAt: now, error: 'Cancelled by operator' },
    });

    this.events.emit({
      type: 'workflow.run',
      workflowRunId: id,
      workflowId: run.workflowId,
      status: 'CANCELLED',
    });
    this.logger.log(`Cancelled run ${id}`);

    return this.findOne(id);
  }

  /**
   * Re-runs only what failed, from what already exists.
   *
   * A content run is fifteen minutes of generation across several branches,
   * and one Flow clip failing should not cost the music track that finished
   * beside it. The failed and cancelled nodes, and everything skipped because
   * of them, go back to PENDING; every COMPLETED node keeps its output; the
   * run is RUNNING again and the orchestrator advances it exactly as it would
   * have the first time. Attempt counts are kept, so a node that has failed
   * twice is still a node that has failed twice (docs/adr/0022).
   *
   * Only a settled run: a node still moving may hold a BullMQ entry and a
   * lease, and resetting under it would double-run.
   */
  async retryFailed(id: string): Promise<WorkflowRunDto> {
    const run = await this.db.workflowRun.findUnique({
      where: { id },
      include: { nodeRuns: true, version: true },
    });
    if (!run) throw new NotFoundException(`Run ${id} not found`);
    // A run still RUNNING may hold failed nodes too: the remake mix had nine
    // artworks and eleven songs failed while five video loops waited hours for
    // Flow, and the retry was refused until those finished (nova, 2026-10-04).
    // The reset touches only FAILED/CANCELLED nodes and the SKIPPED nodes
    // below them — never a node in flight — so it is safe while others run.
    const live = run.status === 'RUNNING';
    if (!live && run.status !== 'FAILED' && run.status !== 'CANCELLED') {
      throw new BadRequestException(`Run ${id} is ${run.status}; only a failed, cancelled or running run can be retried`);
    }
    const unsettled = run.nodeRuns.filter((nodeRun) =>
      ['QUEUED', 'RESERVED', 'RUNNING', 'WAITING'].includes(nodeRun.status),
    );
    if (!live && unsettled.length > 0) {
      throw new BadRequestException(
        `Run ${id} still has ${unsettled.length} node(s) in flight: ${unsettled.map((nodeRun) => nodeRun.nodeId).join(', ')}`,
      );
    }

    const graph = parseGraph(run.version.graph);
    if (!graph) throw new BadRequestException(`Run ${id} has no readable graph`);

    const states = Object.fromEntries(run.nodeRuns.map((nodeRun) => [nodeRun.nodeId, nodeRun.status]));
    const failedOnly = retryableNodes(graph, states);
    if (failedOnly.length === 0) {
      throw new BadRequestException(`Run ${id} has no failed node to retry`);
    }
    // The Bin may have taken this run's files by now (a day after it
    // failed): a completed node whose output file is gone is re-run too,
    // with everything built on it, rather than the retry failing on a
    // missing file.
    // Not on a live run: a completed producer's children may be consuming its
    // file right now, and resetting it would pull the input from under them.
    const reset = live ? failedOnly : withMissingProducers(graph, failedOnly, await this.nodesWithMissingFiles(run.nodeRuns));
    const rerun = reset.filter((nodeId) => !failedOnly.includes(nodeId));

    await this.db.$transaction([
      // The NodeRun rows go back to PENDING and lose their failure. Their
      // Jobs are kept: `startNode` re-queues the same Job with its events, so
      // the retry is one more chapter of the node's history rather than a
      // second node, and `attempts` on the NodeRun carries on counting.
      this.db.nodeRun.updateMany({
        where: { workflowRunId: id, nodeId: { in: reset } },
        data: {
          status: 'PENDING',
          error: null,
          errorCode: null,
          remediation: null,
          output: Prisma.DbNull,
          // Cleared with the failure, because it *is* part of the failure:
          // `frameRegenerated` and `wordingRewritten` are what bound the
          // refusal ladder to one pass each (ADR 0030), and leaving them made
          // a retry of a refused node resubmit a byte-identical request — on
          // nova, 2m55s of Flow for a foregone verdict. A retry starts the
          // ladder over, which is the only reading of the button that does
          // anything.
          metadata: Prisma.DbNull,
          queuedAt: new Date(),
          startedAt: null,
          finishedAt: null,
          durationMs: null,
        },
      }),
      this.db.workflowRun.update({
        where: { id },
        data: { status: 'RUNNING', finishedAt: null, error: null },
      }),
    ]);

    this.events.emit({ type: 'workflow.run', workflowRunId: id, workflowId: run.workflowId, status: 'RUNNING' });
    for (const nodeId of reset) {
      const toolId = graph.nodes.find((node) => node.id === nodeId)?.toolId ?? '';
      this.events.emit({ type: 'workflow.node', workflowRunId: id, nodeId, toolId, status: 'PENDING' });
    }
    await this.queue.advanceWorkflow(id);
    this.logger.log(
      `Retrying ${reset.length} node(s) of run ${id}: ${reset.join(', ')}` +
        (rerun.length > 0 ? ` — ${rerun.join(', ')} again because their files were removed` : ''),
    );

    return this.findOne(id);
  }

  /** The completed nodes whose output references an artifact row that no longer exists. */
  private async nodesWithMissingFiles(nodeRuns: readonly { nodeId: string; status: string; output: unknown }[]): Promise<Set<string>> {
    const refs = new Map<string, string[]>();
    for (const nodeRun of nodeRuns) {
      if (nodeRun.status !== 'COMPLETED') continue;
      const ids = fileRefsIn(nodeRun.output);
      if (ids.length > 0) refs.set(nodeRun.nodeId, ids);
    }
    if (refs.size === 0) return new Set();
    const wanted = [...new Set([...refs.values()].flat())];
    const present = new Set(
      (await this.db.artifact.findMany({ where: { id: { in: wanted }, status: 'READY' }, select: { id: true } })).map((row) => row.id),
    );
    return new Set([...refs].filter(([, ids]) => ids.some((artifactId) => !present.has(artifactId))).map(([nodeId]) => nodeId));
  }

  /** Every file this run made, kept out of the Bin — the run page's "Keep files". */
  async keepFiles(id: string, actor: string): Promise<{ updated: number }> {
    const run = await this.db.workflowRun.findUnique({ where: { id }, select: { id: true } });
    if (!run) throw new NotFoundException(`Run ${id} not found`);
    return this.artifacts.keepRun(id, actor);
  }

  /** Aggregate counts for the dashboard's run panel. */
  async stats(): Promise<Record<string, number>> {
    const grouped = await this.db.workflowRun.groupBy({
      by: ['status'],
      _count: { _all: true },
    });

    const stats: Record<string, number> = {
      QUEUED: 0,
      RUNNING: 0,
      COMPLETED: 0,
      FAILED: 0,
      CANCELLED: 0,
    };
    for (const row of grouped) stats[row.status] = row._count._all;

    // How many scheduled runs are going - there is no limit to count against
    // (operator, 2026-10-31).
    stats['SCHEDULED_RUNNING'] = await this.db.workflowRun.count({ where: { status: 'RUNNING', trigger: 'SCHEDULE' } });
    return stats;
  }

  // ─── Deletion ──────────────────────────────────────────────────────────────

  /**
   * Delete the runs named, and the jobs their nodes produced.
   *
   * Deleting a `WorkflowRun` cascades its `NodeRun`s and `ApprovalRequest`s,
   * but not the jobs: the foreign key lives on `Job.nodeRunId` with
   * `onDelete: SetNull`, so those jobs would survive with a null node run —
   * a pile of history nothing can attribute to anything. They go too, through
   * the same detach-first path a direct job delete uses, so the artifacts they
   * produced stay in the object store and stay listed on the Files page.
   *
   * A run that is not terminal is refused, for the reason a live job is: its
   * node runs may hold queue entries and resource leases.
   */
  async removeMany(ids: readonly string[]): Promise<BulkDeleteResult> {
    const unique = [...new Set(ids)];
    const runs = await this.db.workflowRun.findMany({
      where: { id: { in: unique } },
      select: { id: true, status: true },
    });
    const byId = new Map(runs.map((run) => [run.id, run.status]));

    const deletable = runs.filter((run) => isTerminalRunStatus(run.status)).map((run) => run.id);
    const deleted = await this.deleteRuns(deletable);
    const deletedSet = new Set(deletable);

    const results: BulkDeleteResult['results'] = unique.map((id) => {
      const status = byId.get(id);
      if (status === undefined) return { id, deleted: false, error: 'No such run' };
      if (!deletedSet.has(id)) {
        return { id, deleted: false, error: `Still ${status.toLowerCase()} \u2014 cancel it first` };
      }
      return { id, deleted: true };
    });

    this.logger.log(`Bulk delete: removed ${deleted} of ${unique.length} run(s)`);
    return {
      results,
      deleted,
      failed: results.filter((result) => !result.deleted).length,
    };
  }

  /** How many runs a purge would remove. Nothing is deleted. */
  async purgePreview(input: PurgeRunsInput): Promise<PurgePreview> {
    const matched = await this.db.workflowRun.count({ where: runPurgeWhere(input) });
    return { matched: Math.min(matched, input.limit) };
  }

  /** Delete every run matching a filter, up to `limit`, in bounded batches. */
  async purge(input: PurgeRunsInput): Promise<PurgeResult> {
    const where = runPurgeWhere(input);
    let deleted = 0;

    while (deleted < input.limit) {
      const batch = await this.db.workflowRun.findMany({
        where,
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: Math.min(PURGE_BATCH_SIZE, input.limit - deleted),
      });
      if (batch.length === 0) break;
      const removed = await this.deleteRuns(batch.map((run) => run.id));
      if (removed === 0) break;
      deleted += removed;
    }

    const remaining = await this.db.workflowRun.count({ where });
    this.logger.log(`Purge: removed ${deleted} run(s), ${remaining} still match`);
    return { deleted, hasMore: remaining > 0 };
  }

  /**
   * The jobs first, then the runs.
   *
   * That order matters: once the run is gone its node runs are gone with it,
   * and there is nothing left to find the jobs by.
   */
  private async deleteRuns(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const targets = [...ids];

    const jobs = await this.db.job.findMany({
      where: { nodeRun: { workflowRunId: { in: targets } } },
      select: { id: true },
    });
    await deleteJobsDetachingArtifacts(this.db, jobs.map((job) => job.id));

    const { count } = await this.db.workflowRun.deleteMany({ where: { id: { in: targets } } });
    return count;
  }
}

/**
 * The filter a run purge deletes by.
 *
 * As with jobs, omitting `status` means every *terminal* status rather than
 * every status: a QUEUED or RUNNING run owns node runs whose jobs are live.
 */
export function runPurgeWhere(input: PurgeRunsInput): Prisma.WorkflowRunWhereInput {
  const cutoff = cutoffFor(input.olderThanDays);
  return {
    status: input.status ? input.status : { in: [...TERMINAL_RUN_STATUSES] },
    ...(input.workflowId ? { workflowId: input.workflowId } : {}),
    ...(cutoff ? { createdAt: { lt: cutoff } } : {}),
  };
}

type RunRow = {
  id: string;
  workflowId: string;
  status: WorkflowRunDto['status'];
  trigger: WorkflowRunDto['trigger'];
  error: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  workflow: { name: string };
  version: { version: number; graph: Prisma.JsonValue };
  nodeRuns: Array<NodeRun & { job?: { id: string } | null }>;
};

function toRunDto(run: RunRow, options: { includeGraph: boolean }): WorkflowRunDto {
  const nodeRuns = run.nodeRuns.map(toNodeRunDto);
  const firstStart = nodeRuns
    .map((node) => node.startedAt)
    .filter((value): value is string => value !== null)
    .sort()[0];

  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: run.workflow.name,
    workflowVersion: run.version.version,
    status: run.status,
    trigger: run.trigger,
    error: run.error,
    createdAt: run.createdAt.toISOString(),
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    durationMs: duration(run.startedAt, run.finishedAt),
    // Queue wait is measured to the first node actually starting, which is the
    // number that tells you whether the scheduler is the bottleneck.
    queueWaitMs: firstStart
      ? Math.max(0, new Date(firstStart).getTime() - run.createdAt.getTime())
      : null,
    ...(options.includeGraph
      ? { graph: parseGraph(run.version.graph) ?? EMPTY_GRAPH, nodeRuns }
      : {}),
  };
}

function toNodeRunDto(nodeRun: NodeRun & { job?: { id: string; scheduledFor?: Date | null; blockedReason?: string | null } | null }): NodeRunDto {
  return {
    id: nodeRun.id,
    workflowRunId: nodeRun.workflowRunId,
    nodeId: nodeRun.nodeId,
    toolId: nodeRun.toolId,
    status: nodeRun.status,
    attempts: nodeRun.attempts,
    input: nodeRun.resolvedInput ?? null,
    output: nodeRun.output ?? null,
    metadata: nodeRun.metadata ?? null,
    error: nodeRun.error,
    errorCode: nodeRun.errorCode,
    remediation: nodeRun.remediation,
    jobId: nodeRun.job?.id ?? null,
    scheduledFor: nodeRun.job?.scheduledFor?.toISOString() ?? null,
    blockedReason: nodeRun.job?.blockedReason ?? null,
    queuedAt: nodeRun.queuedAt.toISOString(),
    startedAt: nodeRun.startedAt?.toISOString() ?? null,
    finishedAt: nodeRun.finishedAt?.toISOString() ?? null,
    // Prefer the value the worker recorded; fall back to the timestamps for
    // rows written before the column existed.
    durationMs: nodeRun.durationMs ?? duration(nodeRun.startedAt, nodeRun.finishedAt),
  };
}

function duration(from: Date | null, to: Date | null): number | null {
  if (!from || !to) return null;
  return Math.max(0, to.getTime() - from.getTime());
}

function parseGraph(raw: unknown): WorkflowGraph | null {
  const parsed = workflowGraphSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
