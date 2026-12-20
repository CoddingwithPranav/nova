/**
 * Which of a run's files are intermediates, and may go (ADR 0027).
 *
 * Pure, so the rules can be tested without a database or a bucket. The
 * sweeper reads the rows and deletes what this returns.
 *
 * A file is **final** when the orchestrator marked it so: it reached a review
 * or a publisher (`markFinalArtifacts`). Everything else a gated run produced
 * — scene clips, last frames, a song before it was laid under the film, the
 * stitch before its audio was replaced — was only ever a step towards that.
 */

/** A completed run's steps outlive it this long, in case someone is still looking. */
export const COMPLETED_GRACE_MS = 10 * 60_000;
/**
 * A failed or cancelled run's files sit in the Bin for a day, then go —
 * unless kept. A retry after that re-renders what the Bin deleted
 * (`runs.service.ts`). Was seven days, with nowhere to see the files as a
 * group; the operator asked for a Bin that empties itself.
 */
export const BIN_GRACE_MS = 24 * 60 * 60_000;
/** A node test's output is what the next test of a downstream node binds to (ADR 0017). */
export const TEST_GRACE_MS = 24 * 60 * 60_000;

export interface IntermediateCandidate {
  id: string;
  final: boolean;
  /** The operator pressed Keep (`metadata.kept`). Never deleted by retention. */
  kept: boolean;
  /** The run the producing job belonged to; null for a node test. */
  runId: string | null;
  runStatus: string | null;
  /** When the run finished — or, for a node test, the job. */
  finishedAt: Date | null;
  test: boolean;
}

export interface IntermediateContext {
  now: Date;
  /** Runs with at least one final file — the ones that reached a review or publisher. */
  runsWithFinals: ReadonlySet<string>;
  /** Files something else still shows: a published post's video or thumbnail, an approval's attachments. */
  protectedIds: ReadonlySet<string>;
}

export function selectIntermediates(
  candidates: readonly IntermediateCandidate[],
  context: IntermediateContext,
): string[] {
  const age = (at: Date | null) => (at ? context.now.getTime() - at.getTime() : -1);
  return candidates
    .filter((file) => {
      if (file.final || file.kept || context.protectedIds.has(file.id)) return false;
      if (file.test) return age(file.finishedAt) > TEST_GRACE_MS;
      if (!file.runId) return false;
      if (file.runStatus === 'COMPLETED') {
        // A run with no review and no publisher — a download, a screenshot —
        // has nothing marked final, because its outputs *are* the result.
        return context.runsWithFinals.has(file.runId) && age(file.finishedAt) > COMPLETED_GRACE_MS;
      }
      if (file.runStatus === 'FAILED' || file.runStatus === 'CANCELLED') {
        return age(file.finishedAt) > BIN_GRACE_MS;
      }
      return false;
    })
    .map((file) => file.id);
}

/**
 * When retention will take a file, for the Files page's Bin — or null when
 * nothing scheduled will. Mirrors `selectIntermediates` for the two kinds
 * that expire on a clock of their own: a failed or cancelled run's files, and
 * a node test's. A completed run's intermediates go ten minutes after the
 * run and are never listed as a Bin, so they are null here.
 */
export function expiresAtOf(file: Omit<IntermediateCandidate, 'id'>): Date | null {
  if (file.final || file.kept || !file.finishedAt) return null;
  if (file.test) return new Date(file.finishedAt.getTime() + TEST_GRACE_MS);
  if (file.runStatus === 'FAILED' || file.runStatus === 'CANCELLED') {
    return new Date(file.finishedAt.getTime() + BIN_GRACE_MS);
  }
  return null;
}

/** Whether a file belongs in the Bin: an unfinished run's, or a node test's, and not kept. */
export function inBin(file: Omit<IntermediateCandidate, 'id'>): boolean {
  return expiresAtOf(file) !== null;
}

/** The ids an approval request carries as attachments, whatever shape was stored. */
export function attachmentIdsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === 'string') return [entry];
    if (entry && typeof entry === 'object') {
      const record = entry as Record<string, unknown>;
      const id = record['artifactId'] ?? record['id'];
      return typeof id === 'string' ? [id] : [];
    }
    return [];
  });
}

/**
 * The files a node was handed — `{ artifactId }` references in its resolved
 * input, one level of lists deep. Object references only: a bare string in an
 * input is a caption or a title far more often than an id.
 *
 * Used for runs that finished before finals were marked; see `gateFiles`.
 */
export function fileRefsIn(resolvedInput: unknown): string[] {
  if (!resolvedInput || typeof resolvedInput !== 'object') return [];
  const refs: string[] = [];
  const take = (value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const id = (value as Record<string, unknown>)['artifactId'];
      if (typeof id === 'string' && id !== '') refs.push(id);
    }
  };
  for (const value of Object.values(resolvedInput as Record<string, unknown>)) {
    if (Array.isArray(value)) value.forEach(take);
    else take(value);
  }
  return refs;
}

export interface GateNode {
  runId: string;
  nodeId: string;
  resolvedInput: unknown;
  /** The run's graph edges, as saved in its version. */
  edges: ReadonlyArray<{ source: string; target: string }>;
}

/**
 * A run's finals, recovered from its graph — for runs that finished before the
 * orchestrator marked finals (`markFinalArtifacts`), by the same rule it uses
 * now (`deliverablesOf`): whatever a review or publisher node was handed, and
 * whatever its direct parents produced. The mixed film feeds the review; the
 * scene clips feed the stitch, never the review.
 */
export function gateFiles(
  gates: readonly GateNode[],
  outputOf: (runId: string, nodeId: string) => unknown,
): Map<string, Set<string>> {
  const byRun = new Map<string, Set<string>>();
  for (const gate of gates) {
    const files = byRun.get(gate.runId) ?? new Set<string>();
    for (const id of fileRefsIn(gate.resolvedInput)) files.add(id);
    for (const edge of gate.edges) {
      if (edge.target !== gate.nodeId) continue;
      for (const id of fileRefsIn(outputOf(gate.runId, edge.source))) files.add(id);
    }
    if (files.size > 0) byRun.set(gate.runId, files);
  }
  return byRun;
}
