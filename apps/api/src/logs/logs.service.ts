import { Injectable, Logger } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@homelab/db';
import { PURGE_BATCH_SIZE, cutoffFor } from '@homelab/shared';
import type {
  BulkDeleteResult,
  LogEntryDto,
  LogPage,
  LogQuery,
  PurgeLogsInput,
  PurgePreview,
  PurgeResult,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * The structured log query.
 *
 * Every line the platform emits is a JobEvent row, and every job knows whether
 * it was a manual run or one node of a workflow. That makes "show me
 * everything this workflow did" a filter over one table rather than a search
 * across process output (docs/logging.md).
 */
@Injectable()
export class LogsService {
  private readonly logger = new Logger(LogsService.name);

  constructor(private readonly prisma: PrismaService) {}

  private get db(): PrismaClient {
    return this.prisma.client;
  }

  async query(query: LogQuery): Promise<LogPage> {
    const where = logWhere(query);

    const rows = await this.db.jobEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: query.take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      include: {
        job: {
          select: {
            toolId: true,
            status: true,
            startedAt: true,
            finishedAt: true,
            nodeRun: { select: { nodeId: true, workflowRunId: true, run: { select: { workflowId: true } } } },
          },
        },
      },
    });

    const hasMore = rows.length > query.take;
    const page = hasMore ? rows.slice(0, query.take) : rows;

    return {
      entries: page.map(toLogEntry),
      nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
    };
  }

  // ─── Deletion ──────────────────────────────────────────────────────────────

  /**
   * Delete the log entries named.
   *
   * The only one of the three bulk deletes with no status rule. A `JobEvent`
   * is inert — it holds no queue entry, no resource lease and no bytes — so
   * clearing the DEBUG chatter of a job that is still running loses noise and
   * nothing else. That is the case this exists for: DEBUG lines are most of
   * the table.
   *
   * Still reported per-id rather than as a count, so the caller learns which
   * of its selection had already been cascaded away by a job deletion.
   */
  async removeMany(ids: readonly string[]): Promise<BulkDeleteResult> {
    const unique = [...new Set(ids)];
    const found = await this.db.jobEvent.findMany({
      where: { id: { in: unique } },
      select: { id: true },
    });
    const present = new Set(found.map((row) => row.id));

    const { count } = await this.db.jobEvent.deleteMany({ where: { id: { in: [...present] } } });

    const results: BulkDeleteResult['results'] = unique.map((id) =>
      present.has(id) ? { id, deleted: true } : { id, deleted: false, error: 'No such log entry' },
    );
    return { results, deleted: count, failed: results.filter((r) => !r.deleted).length };
  }

  /** How many entries a purge would remove. Nothing is deleted. */
  async purgePreview(input: PurgeLogsInput): Promise<PurgePreview> {
    const matched = await this.db.jobEvent.count({ where: logWhere(input) });
    return { matched: Math.min(matched, input.limit) };
  }

  /**
   * Clear every log entry matching a filter, up to `limit`.
   *
   * Batched by id rather than issued as one `deleteMany`, because this is the
   * largest table in the schema by a wide margin and the filter is written by
   * someone who has not seen the rows. One statement over a year of DEBUG
   * lines is a long lock on a small machine.
   */
  async purge(input: PurgeLogsInput): Promise<PurgeResult> {
    const where = logWhere(input);
    let deleted = 0;

    while (deleted < input.limit) {
      const batch = await this.db.jobEvent.findMany({
        where,
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: Math.min(PURGE_BATCH_SIZE, input.limit - deleted),
      });
      if (batch.length === 0) break;
      const { count } = await this.db.jobEvent.deleteMany({
        where: { id: { in: batch.map((row) => row.id) } },
      });
      if (count === 0) break;
      deleted += count;
    }

    const remaining = await this.db.jobEvent.count({ where });
    this.logger.log(`Purge: removed ${deleted} log entr(ies), ${remaining} still match`);
    return { deleted, hasMore: remaining > 0 };
  }
}

/**
 * One filter, two callers: the log viewer and the purge.
 *
 * Deliberately shared. If a purge described the rows it deletes even slightly
 * differently from the way the viewer describes the rows it shows, "delete
 * what I am looking at" would quietly delete something else.
 *
 * `since`/`until` come from the viewer, which filters a window; `olderThanDays`
 * comes from the purge, which is always "everything before". They compose:
 * both narrow `createdAt`, and the purge's cut-off wins where they overlap
 * because it is applied as the tighter `lt`.
 */
export function logWhere(
  filter: Partial<LogQuery> & { olderThanDays?: number | undefined },
): Prisma.JobEventWhereInput {
  const cutoff = cutoffFor(filter.olderThanDays);
  const until = cutoff ?? (filter.until ? new Date(filter.until) : undefined);

  return {
    ...(filter.level ? { level: filter.level } : {}),
    ...(filter.jobId ? { jobId: filter.jobId } : {}),
    // Postgres ILIKE via Prisma's insensitive mode — the log viewer's search
    // is a convenience, not an index-backed full-text query.
    ...(filter.q ? { message: { contains: filter.q, mode: 'insensitive' as const } } : {}),
    ...(filter.since || until
      ? {
          createdAt: {
            ...(filter.since ? { gte: new Date(filter.since) } : {}),
            ...(cutoff ? { lt: cutoff } : until ? { lte: until } : {}),
          },
        }
      : {}),
    ...(filter.toolId || filter.status || filter.workflowId || filter.workflowRunId || filter.nodeId
      ? {
          job: {
            ...(filter.toolId ? { toolId: filter.toolId } : {}),
            ...(filter.status ? { status: filter.status } : {}),
            ...(filter.workflowRunId || filter.workflowId || filter.nodeId
              ? {
                  nodeRun: {
                    ...(filter.nodeId ? { nodeId: filter.nodeId } : {}),
                    ...(filter.workflowRunId ? { workflowRunId: filter.workflowRunId } : {}),
                    ...(filter.workflowId ? { run: { workflowId: filter.workflowId } } : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

type LogRow = {
  id: string;
  createdAt: Date;
  level: LogEntryDto['level'];
  message: string;
  progress: number | null;
  jobId: string;
  job: {
    toolId: string;
    status: LogEntryDto['jobStatus'];
    startedAt: Date | null;
    finishedAt: Date | null;
    nodeRun: { nodeId: string; workflowRunId: string; run: { workflowId: string } } | null;
  };
};

function toLogEntry(row: LogRow): LogEntryDto {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    level: row.level,
    message: row.message,
    progress: row.progress,
    jobId: row.jobId,
    toolId: row.job.toolId,
    jobStatus: row.job.status,
    durationMs:
      row.job.startedAt && row.job.finishedAt
        ? Math.max(0, row.job.finishedAt.getTime() - row.job.startedAt.getTime())
        : null,
    workflowId: row.job.nodeRun?.run.workflowId ?? null,
    workflowRunId: row.job.nodeRun?.workflowRunId ?? null,
    nodeId: row.job.nodeRun?.nodeId ?? null,
  };
}
