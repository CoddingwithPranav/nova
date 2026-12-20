import type { Prisma, PrismaClient } from '@homelab/db';
import type { MemoryEntry, ToolMemory } from '@homelab/tool-sdk';

/**
 * `ctx.memory`, backed by the `node_memory` table (docs/adr/0029).
 *
 * The database is the source of truth, so what a series remembers survives a
 * worker restart, a Redis flush and clearing the job history — the entries
 * carry plain ids, not relations. Two rules make it safe to read back:
 *
 * - **This run is not its own past.** An entry written earlier in the same run
 *   (the idea node retried, or regenerated after a review) is left out, so an
 *   episode never reads itself as the previous one.
 * - **An episode that never went out is not remembered.** Entries from a run
 *   that ended FAILED or CANCELLED are skipped — its story was never seen, and
 *   the next episode should follow the last one that was.
 */
export function createNodeMemory(
  prisma: PrismaClient,
  owner: { jobId: string; workflowRunId: string | null },
): ToolMemory {
  return {
    async recent(scope: string, limit: number): Promise<MemoryEntry[]> {
      const take = Math.max(1, Math.min(50, Math.floor(limit)));
      const rows = await prisma.nodeMemory.findMany({
        where: {
          scope,
          // `not` alone would also drop rows with no run at all — a manual
          // run's entry — because SQL's NULL never equals or differs.
          ...(owner.workflowRunId
            ? { OR: [{ workflowRunId: null }, { workflowRunId: { not: owner.workflowRunId } }] }
            : {}),
        },
        orderBy: { createdAt: 'desc' },
        // Room for the entries skipped below without a second query.
        take: take * 3,
      });

      const runIds = [...new Set(rows.map((row) => row.workflowRunId).filter((id): id is string => id !== null))];
      const dead = new Set(
        runIds.length === 0
          ? []
          : (
              await prisma.workflowRun.findMany({
                where: { id: { in: runIds }, status: { in: ['FAILED', 'CANCELLED'] } },
                select: { id: true },
              })
            ).map((run) => run.id),
      );

      return rows
        .filter((row) => !(row.workflowRunId && dead.has(row.workflowRunId)))
        .slice(0, take)
        .reverse()
        .map((row) => ({
          value: (row.value && typeof row.value === 'object' && !Array.isArray(row.value) ? row.value : {}) as Record<string, unknown>,
          createdAt: row.createdAt.toISOString(),
        }));
    },

    async append(scope: string, value: Record<string, unknown>): Promise<void> {
      // One entry per scope per run: a regenerated idea replaces the one it
      // regenerated, rather than both being remembered as episodes.
      await prisma.$transaction([
        prisma.nodeMemory.deleteMany({
          where: owner.workflowRunId ? { scope, workflowRunId: owner.workflowRunId } : { scope, jobId: owner.jobId },
        }),
        prisma.nodeMemory.create({
          data: {
            scope,
            value: value as Prisma.InputJsonValue,
            jobId: owner.jobId,
            workflowRunId: owner.workflowRunId,
          },
        }),
      ]);
    },
  };
}
