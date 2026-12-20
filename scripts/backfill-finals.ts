/**
 * Stamps `metadata.final` on the artifacts earlier runs handed to their review
 * gate or publisher — the mark the orchestrator now writes as it goes.
 *
 *     pnpm finals:backfill
 *
 * Idempotent: a marked artifact is left alone. Reads each such node's
 * resolved input, which is where the artifact references were when the node
 * ran, so nothing is guessed from filenames.
 */
import { createPrismaClient, Prisma } from '@homelab/db';
import { artifactIdOf } from '@homelab/tool-sdk';

const prisma = createPrismaClient();
await prisma.$connect();

const nodes = await prisma.nodeRun.findMany({
  where: { toolId: { in: ['approval.request', 'youtube.publish'] } },
  select: {
    id: true,
    nodeId: true,
    resolvedInput: true,
    queuedAt: true,
    run: {
      select: {
        id: true,
        workflowId: true,
        workflow: { select: { name: true } },
        version: { select: { graph: true } },
        nodeRuns: { select: { nodeId: true, output: true } },
      },
    },
  },
  orderBy: { queuedAt: 'asc' },
});

let marked = 0;
let seen = 0;
for (const node of nodes) {
  const graph = node.run.version.graph as { edges?: { source: string; target: string }[] };
  const outputs = Object.fromEntries(node.run.nodeRuns.map((entry) => [entry.nodeId, entry.output]));
  // The same rule the orchestrator applies as it goes: the gate's own file
  // bindings, plus what the nodes directly upstream of it produced.
  const candidates = new Set<string>();
  const collect = (value: unknown) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item && typeof item === 'object') {
        const id = artifactIdOf(item);
        if (id) candidates.add(id);
      }
    }
  };
  for (const value of Object.values((node.resolvedInput ?? {}) as Record<string, unknown>)) collect(value);
  for (const edge of graph.edges ?? []) {
    if (edge.target !== node.nodeId) continue;
    const output = outputs[edge.source];
    if (!output || typeof output !== 'object') continue;
    for (const value of Object.values(output as Record<string, unknown>)) collect(value);
  }
  const rows = await prisma.artifact.findMany({ where: { id: { in: [...candidates] } }, select: { id: true } });
  const ids = new Set(rows.map((row) => row.id));
  if (ids.size === 0) continue;

  await prisma.approvalRequest.updateMany({ where: { nodeRunId: node.id }, data: { attachments: [...ids] } });

  for (const id of ids) {
    const row = await prisma.artifact.findUnique({ where: { id }, select: { id: true, metadata: true } });
    if (!row) continue;
    seen += 1;
    const metadata = (row.metadata ?? {}) as Record<string, unknown>;
    if (metadata['final'] === true) continue;
    await prisma.artifact.update({
      where: { id },
      data: {
        metadata: {
          ...metadata,
          final: true,
          finalOf: {
            workflowRunId: node.run.id,
            workflowId: node.run.workflowId,
            workflowName: node.run.workflow.name,
            nodeId: node.nodeId,
            at: node.queuedAt.toISOString(),
          },
        } as Prisma.InputJsonValue,
      },
    });
    marked += 1;
    console.log(`  final  ${id}  ${node.run.workflow.name} / ${node.nodeId}`);
  }
}
console.log(`${marked} marked, ${seen - marked} already marked, from ${nodes.length} gate/publisher nodes.`);
await prisma.$disconnect();
