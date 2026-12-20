import type { PrismaClient } from '@homelab/db';

/**
 * Delete jobs without deleting the bytes they produced.
 *
 * `Artifact.jobId` is declared `onDelete: Cascade`, so deleting a job would
 * take its artifact *rows* with it — and the objects in the store would stay,
 * referenced by nothing. They would not appear on the Files page, no bulk
 * delete could reach them, and the reconciler would never look at them,
 * because every one of those reads a row. The space would simply be gone.
 *
 * So the artifacts are detached first. `Artifact.jobId` is already nullable
 * (uploads have no job), and an orphaned artifact keeps its `storageKey`,
 * which is what the Files page lists and what `POST /artifacts/bulk-delete`
 * removes properly, two-phase, through the `StorageAdapter`. Clearing history
 * and reclaiming disk stay two separate decisions, which is what "delete the
 * jobs, not the artifacts" has to mean if it is not to leak.
 *
 * `JobEvent` is left to cascade: a log line about a job that no longer exists
 * is not something anyone can act on.
 */
export async function deleteJobsDetachingArtifacts(
  client: PrismaClient,
  ids: readonly string[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const targets = [...ids];
  return client.$transaction(async (tx) => {
    await tx.artifact.updateMany({ where: { jobId: { in: targets } }, data: { jobId: null } });
    const { count } = await tx.job.deleteMany({ where: { id: { in: targets } } });
    return count;
  });
}
