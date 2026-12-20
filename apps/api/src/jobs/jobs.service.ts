import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { toolRegistry } from '@homelab/tool-registry';
import { Prisma, type Artifact, type JobEvent, type NodeRun } from '@homelab/db';
import {
  PURGE_BATCH_SIZE,
  TERMINAL_JOB_STATUSES,
  cutoffFor,
  isTerminalStatus,
  type BulkDeleteResult,
  type CreateJobInput,
  type JobDto,
  type JobEventDto,
  type JobStats,
  type ListJobsQuery,
  type PurgeJobsInput,
  type PurgePreview,
  type PurgeResult,
} from '@homelab/shared';
import { toArtifactDto } from '../artifacts/artifact.mapper.js';
import { deleteJobsDetachingArtifacts } from '../common/job-deletion.js';
import { EventsService } from '../events/events.service.js';
import { LabSettingsService } from '../settings/lab-settings.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { QueueService } from '../queue/queue.service.js';

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly events: EventsService,
    private readonly labSettings: LabSettingsService,
  ) {}

  /**
   * Validates against the target tool's own schema and writes the Job row.
   *
   * It deliberately does **not** enqueue. Admission belongs to the resource
   * scheduler in the worker, which reserves the tool's declared resources
   * before anything reaches BullMQ — so a queued job is always a job the
   * machine can actually run (docs/resource-scheduler.md).
   *
   * `testOrigin` is internal — never accepted from `POST /jobs`'s public
   * body, only passed by `WorkflowsService.testNode`. It stamps which
   * workflow and node this job tested, so a later test of a node bound to
   * this one can resolve that binding from what this job produced, without a
   * real `WorkflowRun` ever having happened (see `Job.testWorkflowId`).
   */
  async create(
    input: CreateJobInput,
    userId?: string,
    testOrigin?: { workflowId: string; nodeId: string },
  ): Promise<JobDto> {
    const tool = toolRegistry.get(input.toolId);
    if (!tool) throw new NotFoundException(`Unknown tool: ${input.toolId}`);

    const toolRow = await this.prisma.client.tool.findUnique({ where: { id: tool.id } });
    if (toolRow && !toolRow.enabled) {
      throw new BadRequestException(`Tool "${tool.id}" is disabled`);
    }

    const { automation } = await this.labSettings.get();
    if (!automation.enabled) {
      throw new BadRequestException('Automations are paused — turn them back on in Settings before starting new work.');
    }

    // Returning the original rather than running again is the whole point: a
    // retried submission of an upload or a send must not duplicate it (§40).
    if (input.idempotencyKey) {
      const existing = await this.prisma.client.job.findFirst({
        where: { toolId: tool.id, idempotencyKey: input.idempotencyKey },
      });
      if (existing) {
        this.logger.log(`Idempotency key hit for ${tool.id}: returning job ${existing.id}`);
        return this.findOne(existing.id);
      }
    }

    // Throws ToolInputError -> 400 via ToolErrorFilter.
    const validated = toolRegistry.validateInput(input.toolId, input.input);

    const job = await this.prisma.client.job.create({
      data: {
        toolId: tool.id,
        input: validated as object,
        priority: input.priority ?? 5,
        userId: userId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        testWorkflowId: testOrigin?.workflowId ?? null,
        testNodeId: testOrigin?.nodeId ?? null,
        events: { create: { level: 'INFO', message: 'Job queued', progress: 0 } },
      },
    });

    // Without this the Jobs page learns nothing until the scheduler admits the
    // job: the worker publishes every transition *except* the first one, so a
    // submission was invisible until it reached RESERVED — which is why the
    // list looked frozen. The row is already written, so the event is a
    // notification about a fact, not the fact itself.
    this.events.emit({
      type: 'job.status',
      jobId: job.id,
      toolId: job.toolId,
      status: 'QUEUED',
    });

    return this.findOne(job.id);
  }

  async list(query: ListJobsQuery): Promise<{ jobs: JobDto[]; nextCursor: string | null }> {
    const rows = await this.prisma.client.job.findMany({
      where: {
        ...(query.status ? { status: query.status } : {}),
        ...(query.toolId ? { toolId: query.toolId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: query.take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      include: { artifacts: true, nodeRun: true },
    });

    const hasMore = rows.length > query.take;
    const page = hasMore ? rows.slice(0, query.take) : rows;

    return {
      jobs: page.map((row) => toJobDto(row)),
      nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async findOne(id: string): Promise<JobDto> {
    const job = await this.prisma.client.job.findUnique({
      where: { id },
      include: {
        artifacts: { orderBy: { createdAt: 'asc' } },
        events: { orderBy: { createdAt: 'asc' }, take: 500 },
        nodeRun: true,
      },
    });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    return toJobDto(job);
  }

  async stats(): Promise<JobStats> {
    const grouped = await this.prisma.client.job.groupBy({
      by: ['status'],
      _count: { _all: true },
    });

    const stats: JobStats = {
      QUEUED: 0,
      RESERVED: 0,
      RUNNING: 0,
      WAITING: 0,
      COMPLETED: 0,
      FAILED: 0,
      CANCELLED: 0,
    };
    for (const row of grouped) {
      stats[row.status] = row._count._all;
    }
    return stats;
  }

  /**
   * A job that has not started is cancelled outright; a running one gets a
   * cancel flag the worker observes through ToolContext.signal, which also
   * releases its resource reservation.
   */
  async cancel(id: string): Promise<JobDto> {
    const job = await this.prisma.client.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    if (isTerminalStatus(job.status)) {
      throw new BadRequestException(`Job ${id} is already ${job.status}`);
    }

    const removed = await this.queue.removeIfWaiting(id);
    await this.queue.requestCancel(id);

    // A QUEUED job was never admitted, so no worker will ever see the flag —
    // finish it here. A RESERVED job may already be in the queue, hence the
    // removal check above.
    if (removed || job.status === 'QUEUED') {
      await this.prisma.client.job.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          finishedAt: new Date(),
          blockedReason: null,
          events: { create: { level: 'WARN', message: 'Cancelled before starting' } },
        },
      });
      await this.queue.releaseResources(id);
      if (job.nodeRunId) {
        await this.prisma.client.nodeRun.update({
          where: { id: job.nodeRunId },
          data: { status: 'CANCELLED', finishedAt: new Date() },
        });
      }
    } else {
      await this.prisma.client.jobEvent.create({
        data: { jobId: id, level: 'WARN', message: 'Cancellation requested' },
      });
    }

    return this.findOne(id);
  }

  /** Re-submits the same input as a fresh job; history of the original is kept. */
  async retry(id: string, userId?: string): Promise<JobDto> {
    const job = await this.prisma.client.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    if (!isTerminalStatus(job.status)) {
      throw new BadRequestException(`Job ${id} is still ${job.status}`);
    }
    // Deliberately without the original idempotency key: an explicit retry is
    // the operator asking for the side effect again.
    return this.create({ toolId: job.toolId, input: job.input, priority: job.priority }, userId);
  }

  // ─── Deletion ──────────────────────────────────────────────────────────────

  /**
   * Delete the jobs named, and report on each one.
   *
   * Per-id rather than all-or-nothing, matching `POST /artifacts/bulk-delete`:
   * an operator who selected forty rows and caught one still-running job wants
   * the other thirty-nine gone and a note about the one, not a failed request.
   *
   * A job that is not terminal is refused. QUEUED, RESERVED, RUNNING or
   * WAITING means there may be a live BullMQ entry and, for RESERVED and
   * RUNNING, a `ResourceLease` the scheduler's ledger is still counting.
   * Deleting the row cascades the lease away without ever releasing it, so the
   * budget it held is lost until the worker restarts — the job would be gone
   * and the machine would quietly believe it had less capacity than it does.
   */
  async removeMany(ids: readonly string[]): Promise<BulkDeleteResult> {
    const unique = [...new Set(ids)];
    const jobs = await this.prisma.client.job.findMany({
      where: { id: { in: unique } },
      select: { id: true, status: true },
    });
    const byId = new Map(jobs.map((job) => [job.id, job.status]));

    const deletable = jobs.filter((job) => isTerminalStatus(job.status)).map((job) => job.id);
    const deleted = await deleteJobsDetachingArtifacts(this.prisma.client, deletable);
    const deletedSet = new Set(deletable);

    const results: BulkDeleteResult['results'] = unique.map((id) => {
      const status = byId.get(id);
      if (status === undefined) return { id, deleted: false, error: 'No such job' };
      if (!deletedSet.has(id)) {
        return { id, deleted: false, error: `Still ${status.toLowerCase()} \u2014 cancel it first` };
      }
      return { id, deleted: true };
    });

    this.logger.log(`Bulk delete: removed ${deleted} of ${unique.length} job(s)`);
    return {
      results,
      deleted,
      failed: results.filter((result) => !result.deleted).length,
    };
  }

  /** How many jobs a purge would remove. Shown before the operator confirms. */
  async purgePreview(input: PurgeJobsInput): Promise<PurgePreview> {
    const matched = await this.prisma.client.job.count({ where: jobPurgeWhere(input) });
    return { matched: Math.min(matched, input.limit) };
  }

  /**
   * Delete every job matching a filter, up to `limit`.
   *
   * Batched rather than one `deleteMany`, because the filter is written by
   * someone who has not seen the rows and may match a year of history. Each
   * batch is its own transaction, so the lock is short, the memory is bounded,
   * and an interrupted purge leaves a consistent database with less history
   * rather than a rolled-back one with all of it.
   */
  async purge(input: PurgeJobsInput): Promise<PurgeResult> {
    const where = jobPurgeWhere(input);
    let deleted = 0;

    while (deleted < input.limit) {
      const batch = await this.prisma.client.job.findMany({
        where,
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: Math.min(PURGE_BATCH_SIZE, input.limit - deleted),
      });
      if (batch.length === 0) break;
      const removed = await deleteJobsDetachingArtifacts(
        this.prisma.client,
        batch.map((job) => job.id),
      );
      // A batch that matched but deleted nothing would spin forever; it cannot
      // happen through this filter, but the loop should not depend on that.
      if (removed === 0) break;
      deleted += removed;
    }

    const remaining = await this.prisma.client.job.count({ where });
    this.logger.log(`Purge: removed ${deleted} job(s), ${remaining} still match`);
    return { deleted, hasMore: remaining > 0 };
  }
}

/**
 * The filter a job purge deletes by.
 *
 * Omitting `status` means every *terminal* status, never every status. A
 * filter aimed at "everything older than a week" must not sweep up a job that
 * is running right now because it was submitted eight days ago and has not
 * finished — which is exactly the shape of a long Kaggle generation.
 */
export function jobPurgeWhere(input: PurgeJobsInput): Prisma.JobWhereInput {
  const cutoff = cutoffFor(input.olderThanDays);
  return {
    status: input.status ? input.status : { in: [...TERMINAL_JOB_STATUSES] },
    ...(input.toolId ? { toolId: input.toolId } : {}),
    ...(cutoff ? { createdAt: { lt: cutoff } } : {}),
  };
}

/** A Job row with the relations optionally included, depending on the query. */
type JobRow = Prisma.JobGetPayload<object> & {
  artifacts?: Artifact[];
  events?: JobEvent[];
  nodeRun?: NodeRun | null;
};

/** A gateway job id saved on a checkpoint, if this job left work running. */
function gatewayJobIdOf(checkpoint: unknown): string | null {
  if (!checkpoint || typeof checkpoint !== 'object') return null;
  const id = (checkpoint as { gatewayJobId?: unknown }).gatewayJobId;
  return typeof id === 'string' && id ? id : null;
}

function toJobDto(job: JobRow): JobDto {
  return {
    id: job.id,
    toolId: job.toolId,
    status: job.status,
    progress: job.progress,
    input: job.input,
    output: job.output ?? null,
    metadata: job.metadata ?? null,
    error: job.error,
    errorCode: job.errorCode,
    remediation: job.remediation,
    attempts: job.attempts,
    priority: job.priority,
    blockedReason: job.blockedReason,
    scheduledFor: job.scheduledFor?.toISOString() ?? null,
    outageSince: job.outageSince?.toISOString() ?? null,
    // The id alone: the rest of a checkpoint is the tool's own bookkeeping.
    resumesGatewayJob: gatewayJobIdOf(job.checkpoint),
    nodeRunId: job.nodeRunId,
    workflowRunId: job.nodeRun?.workflowRunId ?? null,
    nodeId: job.nodeRun?.nodeId ?? null,
    createdAt: job.createdAt.toISOString(),
    startedAt: job.startedAt?.toISOString() ?? null,
    finishedAt: job.finishedAt?.toISOString() ?? null,
    ...(job.artifacts ? { artifacts: job.artifacts.map(toArtifactDto) } : {}),
    ...(job.events
      ? {
          events: job.events.map(toJobEventDto),
          // The last line that carried a progress figure — the one the tool
          // meant as a status, not every INFO line it happened to log.
          progressMessage: job.events.filter((event) => event.progress !== null).at(-1)?.message ?? null,
        }
      : {}),
  };
}

function toJobEventDto(event: JobEvent): JobEventDto {
  return {
    id: event.id,
    jobId: event.jobId,
    level: event.level,
    message: event.message,
    progress: event.progress,
    createdAt: event.createdAt.toISOString(),
  };
}
