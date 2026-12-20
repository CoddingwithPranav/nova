import type { Artifact } from '@homelab/db';
import { objectPrefixOf } from '@homelab/storage';
import type { ArtifactDetail, ArtifactDto, ArtifactListItem } from '@homelab/shared';
import { expiresAtOf } from './intermediates.js';

/**
 * The one place a stored artifact becomes a response.
 *
 * Every mapper here drops `storageKey`. It is an internal address — which
 * bucket and which object — and it changes when the backend does, so a client
 * that learned it would be coupled to a storage layout the whole abstraction
 * exists to keep replaceable. Keeping the omission in a single function is what
 * stops a second endpoint quietly reintroducing it.
 */

export function toArtifactDto(artifact: Artifact): ArtifactDto {
  return {
    id: artifact.id,
    jobId: artifact.jobId,
    source: artifact.source,
    kind: artifact.kind,
    filename: artifact.filename,
    mimeType: artifact.mimeType,
    // BigInt on the row, because a large video overflows an Int; number on the
    // wire, because JSON has no bigint. The conversion happens here and only
    // here, and is exact far past any size this lab will store.
    bytes: Number(artifact.bytes),
    metadata: (artifact.metadata as Record<string, unknown> | null) ?? null,
    createdAt: artifact.createdAt.toISOString(),
  };
}

/** The owning job as the list needs it, including who the job is attributed to — and the run it was a node of. */
export interface ArtifactJobRelation {
  id: string;
  toolId: string;
  status: string;
  finishedAt: Date | null;
  nodeRunId: string | null;
  testWorkflowId: string | null;
  user: { id: string; name: string; email: string } | null;
  nodeRun: {
    run: { id: string; workflowId: string; status: string; finishedAt: Date | null; workflow: { name: string } };
  } | null;
}

export function toArtifactListItem(
  artifact: Artifact & { job: ArtifactJobRelation | null },
): ArtifactListItem {
  const metadata = (artifact.metadata ?? {}) as Record<string, unknown>;
  const run = artifact.job?.nodeRun?.run ?? null;
  const test = Boolean(artifact.job && !artifact.job.nodeRunId && artifact.job.testWorkflowId);
  const expiresAt = expiresAtOf({
    final: metadata['final'] === true,
    kept: metadata['kept'] === true,
    runId: run?.id ?? null,
    runStatus: run?.status ?? null,
    finishedAt: test ? (artifact.job?.finishedAt ?? null) : (run?.finishedAt ?? null),
    test,
  });
  return {
    ...toArtifactDto(artifact),
    run: run
      ? { id: run.id, workflowId: run.workflowId, name: run.workflow.name, status: run.status, finishedAt: run.finishedAt?.toISOString() ?? null }
      : null,
    kept: metadata['kept'] === true,
    expiresAt: expiresAt?.toISOString() ?? null,
    // Null for an uploaded file: it has no owning job and never acquires one
    // (ADR 0020). The dashboard renders it as "Uploaded" rather than a tool.
    job: artifact.job
      ? {
          id: artifact.job.id,
          toolId: artifact.job.toolId,
          status: artifact.job.status,
          // Null for a job submitted before ownership was recorded, or one
          // whose user has since been deleted (Job.userId is SetNull).
          owner: artifact.job.user
            ? {
                id: artifact.job.user.id,
                name: artifact.job.user.name,
                email: artifact.job.user.email,
              }
            : null,
        }
      : null,
  };
}

export function toArtifactDetail(
  artifact: Artifact & { job: ArtifactJobRelation | null },
  disk: { bytes: number; modifiedAt: Date } | null,
): ArtifactDetail {
  return {
    ...toArtifactListItem(artifact),
    // Enough to locate the object by hand, without being the key itself.
    // Derived from the key rather than rebuilt from kind and job id, so it
    // stays honest for a row written under an older layout or another backend.
    location: objectPrefixOf(artifact.storageKey),
    // The recorded size can drift from the store; the store wins where it answers.
    bytes: disk?.bytes ?? Number(artifact.bytes),
    modifiedAt: disk?.modifiedAt.toISOString() ?? null,
    missing: disk === null,
  };
}
