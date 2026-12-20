import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { Prisma } from '@homelab/db';
import { resolveLabSettings } from '@homelab/shared';
import { toolRegistry } from '@homelab/tool-registry';
import { PrismaService } from '../prisma/prisma.service.js';
import { ArtifactsService } from './artifacts.service.js';
import {
  attachmentIdsOf,
  COMPLETED_GRACE_MS,
  gateFiles,
  selectIntermediates,
  type IntermediateCandidate,
} from './intermediates.js';

/**
 * Deletes the steps a finished run took, keeping what it made (ADR 0027).
 *
 * A thirty-second cartoon leaves four scene clips, three last-frame stills and
 * a stitch behind its one final video. They were only ever inputs to the next
 * node. Settings → Publishing → "Delete intermediate files" turns this off.
 *
 * Deletion goes through `ArtifactsService.removeMany` — the same two-phase
 * path as the Files page, so a crash midway leaves DELETING rows the
 * reconciler finishes rather than a row pointing at nothing.
 */
const SWEEP_INTERVAL_MS = 10 * 60_000;

/** Rows read per page. The scan pages through every candidate each sweep. */
const PAGE = 500;

/** Ids per `removeMany`, the Files page's own bulk limit. */
const DELETE_BATCH = 200;

@Injectable()
export class IntermediateSweeper {
  private readonly logger = new Logger(IntermediateSweeper.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly artifacts: ArtifactsService,
  ) {}

  @Interval(SWEEP_INTERVAL_MS)
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const settings = resolveLabSettings(await this.prisma.client.labSetting.findMany({ where: { key: 'storage' } }));
      if (!settings.storage.deleteIntermediates) return;
      const { deleted, failed } = await this.sweep();
      if (deleted > 0 || failed > 0) {
        this.logger.log(`Deleted ${deleted} intermediate files${failed > 0 ? `; ${failed} left for the reconciler` : ''}`);
      }
    } catch (cause) {
      this.logger.warn(`Intermediate sweep failed: ${String(cause)}`);
    } finally {
      this.running = false;
    }
  }

  async sweep(now = new Date()): Promise<{ deleted: number; failed: number }> {
    const doomed = await this.collectIntermediates(now);
    let deleted = 0;
    let failed = 0;
    for (let start = 0; start < doomed.length; start += DELETE_BATCH) {
      const result = await this.artifacts.removeMany(doomed.slice(start, start + DELETE_BATCH), 'retention (intermediate file)');
      deleted += result.deleted;
      failed += result.failed;
    }
    return { deleted, failed };
  }

  /**
   * What must never be deleted as an intermediate, and which runs have a
   * result at all. One definition, used by the timer and by the operator's
   * cleanup button — two would drift, and the drift would delete a final.
   */
  async protection(): Promise<{ runsWithFinals: Set<string>; protectedIds: Set<string> }> {
    const client = this.prisma.client;

    // The review and every publisher: the nodes whose inputs are a run's result.
    const gateToolIds = toolRegistry
      .list()
      .filter((tool) => tool.approval || tool.social?.role === 'publish')
      .map((tool) => tool.id);

    const [finals, posts, approvals, gates] = await Promise.all([
      client.artifact.findMany({
        where: { metadata: { path: ['final'], equals: true } },
        select: { metadata: true },
      }),
      client.publishedPost.findMany({ select: { videoArtifactId: true, thumbnailArtifactId: true } }),
      client.approvalRequest.findMany({ select: { attachments: true } }),
      // Every completed run's review and publisher nodes. A run that finished
      // before finals were marked has no marks, but it has these — and what
      // flowed into them is its result.
      client.nodeRun.findMany({
        where: { toolId: { in: gateToolIds }, status: 'COMPLETED', run: { status: 'COMPLETED' } },
        select: { workflowRunId: true, nodeId: true, resolvedInput: true, run: { select: { version: { select: { graph: true } } } } },
      }),
    ]);
    const runsWithFinals = new Set(
      finals.flatMap((row) => {
        const finalOf = (row.metadata as { finalOf?: { workflowRunId?: unknown } } | null)?.finalOf;
        return typeof finalOf?.workflowRunId === 'string' ? [finalOf.workflowRunId] : [];
      }),
    );
    const parentKeys = gates.flatMap((gate) =>
      edgesOf(gate.run.version.graph)
        .filter((edge) => edge.target === gate.nodeId)
        .map((edge) => ({ workflowRunId: gate.workflowRunId, nodeId: edge.source })),
    );
    const parents = parentKeys.length
      ? await client.nodeRun.findMany({ where: { OR: parentKeys }, select: { workflowRunId: true, nodeId: true, output: true } })
      : [];
    const outputs = new Map(parents.map((node) => [`${node.workflowRunId}:${node.nodeId}`, node.output]));
    const recovered = gateFiles(
      gates.map((gate) => ({
        runId: gate.workflowRunId,
        nodeId: gate.nodeId,
        resolvedInput: gate.resolvedInput,
        edges: edgesOf(gate.run.version.graph),
      })),
      (runId, nodeId) => outputs.get(`${runId}:${nodeId}`),
    );
    for (const runId of recovered.keys()) runsWithFinals.add(runId);

    const protectedIds = new Set<string>([
      ...[...recovered.values()].flatMap((files) => [...files]),
      ...posts.flatMap((post) => [post.videoArtifactId, post.thumbnailArtifactId].filter((id): id is string => !!id)),
      ...approvals.flatMap((approval) => attachmentIdsOf(approval.attachments)),
    ]);
    return { runsWithFinals, protectedIds };
  }

  /**
   * The intermediates due for deletion right now, by the ADR 0027 rule.
   * `expired` widens it to every Bin item whose clock has run out, which is
   * what the cleanup button asks for; the timer leaves that to its own pass.
   */
  async collectIntermediates(now = new Date()): Promise<string[]> {
    const client = this.prisma.client;
    const settledBefore = new Date(now.getTime() - COMPLETED_GRACE_MS);
    const { runsWithFinals, protectedIds } = await this.protection();

    // Only files whose run — or test job — has settled at all; the pure rule
    // then applies each kind's own grace period.
    const where: Prisma.ArtifactWhereInput = {
      source: 'JOB',
      status: 'READY',
      job: {
        OR: [
          { nodeRun: { run: { status: { in: ['COMPLETED', 'FAILED', 'CANCELLED'] }, finishedAt: { lt: settledBefore } } } },
          { nodeRunId: null, testWorkflowId: { not: null }, finishedAt: { lt: settledBefore } },
        ],
      },
    };
    const select = {
      id: true,
      metadata: true,
      job: {
        select: {
          finishedAt: true,
          testWorkflowId: true,
          nodeRunId: true,
          nodeRun: { select: { workflowRunId: true, run: { select: { status: true, finishedAt: true } } } },
        },
      },
    } satisfies Prisma.ArtifactSelect;

    const doomed: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page: Array<Prisma.ArtifactGetPayload<{ select: typeof select }>> = await client.artifact.findMany({
        where,
        select,
        orderBy: { id: 'asc' },
        take: PAGE,
        skip: cursor ? 1 : 0,
        cursor: cursor ? { id: cursor } : undefined,
      });
      if (page.length === 0) break;
      cursor = page[page.length - 1]!.id;

      const candidates: IntermediateCandidate[] = page.map((row) => {
        const run = row.job?.nodeRun?.run ?? null;
        const test = !row.job?.nodeRunId && !!row.job?.testWorkflowId;
        return {
          id: row.id,
          final: (row.metadata as { final?: unknown } | null)?.final === true,
          kept: (row.metadata as { kept?: unknown } | null)?.kept === true,
          runId: row.job?.nodeRun?.workflowRunId ?? null,
          runStatus: run?.status ?? null,
          finishedAt: test ? (row.job?.finishedAt ?? null) : (run?.finishedAt ?? null),
          test,
        };
      });
      doomed.push(...selectIntermediates(candidates, { now, runsWithFinals, protectedIds }));
      if (page.length < PAGE) break;
    }
    return doomed;
  }
}

/** A saved graph's edges, tolerating a graph that is not the shape expected. */
function edgesOf(graph: unknown): Array<{ source: string; target: string }> {
  const edges = (graph as { edges?: unknown } | null)?.edges;
  if (!Array.isArray(edges)) return [];
  return edges.flatMap((edge) => {
    const { source, target } = (edge ?? {}) as { source?: unknown; target?: unknown };
    return typeof source === 'string' && typeof target === 'string' ? [{ source, target }] : [];
  });
}
