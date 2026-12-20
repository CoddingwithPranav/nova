import type { Edge } from '@xyflow/react';
import type { NodeRunDto, ToolDto, WorkflowGraph, WorkflowNode } from '@homelab/shared';
import { resolveNodeBrand } from '@homelab/shared';
import { outputPaths } from '@homelab/workflow-engine';
import type { ToolFlowNode } from './tool-node';
import type { UpstreamOption } from './node-inspector';

/**
 * Translation between the stored graph and what React Flow renders.
 *
 * The stored graph is the source of truth in both directions: the canvas never
 * holds state the graph does not, so saving is a serialisation rather than a
 * reconciliation (§47).
 */

export function toFlowNodes(
  graph: WorkflowGraph,
  toolsById: Map<string, ToolDto>,
  runStates?: Map<string, NodeRunDto>,
  problemsByNode?: Map<string, string[]>,
): ToolFlowNode[] {
  return graph.nodes.map((node) => {
    const tool = toolsById.get(node.toolId);
    const state = runStates?.get(node.id);
    const entries = Object.entries(node.inputs);

    return {
      id: node.id,
      type: 'tool' as const,
      position: node.position,
      data: {
        tool,
        toolId: node.toolId,
        label: node.label ?? tool?.name ?? node.toolId,
        // Resolved here rather than in the component, because a node that
        // picks its vendor from a dropdown needs its own inputs to answer and
        // this is where they are (docs/node-generation.md).
        brand: tool ? resolveNodeBrand(tool.node, node.inputs) : null,
        boundFields: entries.filter(([, b]) => b.kind === 'binding').map(([field]) => field),
        literalFields: entries.filter(([, b]) => b.kind === 'literal').map(([field]) => field),
        ...(state
          ? {
              status: state.status,
              durationMs: state.durationMs,
              error: state.error,
              errorCode: state.errorCode,
              scheduledFor: state.scheduledFor,
              blockedReason: state.blockedReason,
            }
          : {}),
        problems: problemsByNode?.get(node.id) ?? [],
      },
    };
  });
}

export function toFlowEdges(graph: WorkflowGraph, runStates?: Map<string, NodeRunDto>): Edge[] {
  const outgoing = new Map<string, number>();
  const incoming = new Map<string, number>();
  for (const edge of graph.edges) {
    outgoing.set(edge.source, (outgoing.get(edge.source) ?? 0) + 1);
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1);
  }
  return graph.edges.map((edge) => {
    const sourceState = runStates?.get(edge.source);
    const completed = sourceState?.status === 'COMPLETED';

    // A conditional edge carries the run only for certain decisions. Labelled
    // and tinted, because an unlabelled branch is a graph whose behaviour you
    // cannot read — three identical lines leaving an approval node would say
    // nothing about which one publishes.
    const condition = edge.when && edge.when.length > 0 ? edge.when : null;

    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      // Routed around the nodes in between. A fan-in (several sources into
      // one, like every scene into the stitch) detours below the chain, a
      // fan-out (the idea into every scene) above, so the two never share a lane.
      type: 'routed',
      data: {
        prefer: (incoming.get(edge.target) ?? 0) > (outgoing.get(edge.source) ?? 0) ? 'below' : 'above',
      },
      // A completed upstream node means data has actually flowed along this
      // edge, which is the single most useful thing to see while debugging.
      animated: sourceState?.status === 'RUNNING',
      ...(condition
        ? {
            label: condition.map(readableDecision).join(' / '),
            labelStyle: {
              fill: conditionTone(condition),
              fontSize: 10,
              fontFamily: 'var(--font-mono)',
            },
            labelBgStyle: { fill: 'var(--color-panel)' },
            labelBgPadding: [4, 2] as [number, number],
            labelBgBorderRadius: 3,
          }
        : {}),
      style: {
        stroke: condition
          ? conditionTone(condition)
          : completed
            ? 'var(--color-state-completed)'
            : 'var(--color-line-bright)',
        strokeWidth: completed ? 1.5 : 1,
        // Dashed while undecided: the branch has not been taken yet, and a
        // solid line would claim the run went that way.
        ...(condition && !completed ? { strokeDasharray: '4 3' } : {}),
      },
    };
  });
}

/**
 * Which upstream nodes a given node may read from, and which paths each offers.
 *
 * Only strict ancestors are listed: a node that does not run first cannot be a
 * source, and offering it would only produce a graph that fails halfway.
 */
export function upstreamOptions(
  graph: WorkflowGraph,
  nodeId: string,
  toolsById: Map<string, ToolDto>,
): UpstreamOption[] {
  const predecessors = new Map<string, string[]>();
  for (const node of graph.nodes) predecessors.set(node.id, []);
  for (const edge of graph.edges) predecessors.get(edge.target)?.push(edge.source);

  const ancestors = new Set<string>();
  const stack = [nodeId];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    for (const previous of predecessors.get(current) ?? []) {
      if (ancestors.has(previous)) continue;
      ancestors.add(previous);
      stack.push(previous);
    }
  }

  return graph.nodes
    .filter((node) => ancestors.has(node.id))
    .map((node) => {
      const tool = toolsById.get(node.toolId);
      return {
        nodeId: node.id,
        label: node.label ?? tool?.name ?? node.toolId,
        paths: tool ? outputPaths(tool.outputSchema) : [],
      };
    });
}

/** A node id that is readable in a binding and unique within the graph. */
export function nextNodeId(graph: WorkflowGraph, toolId: string): string {
  const base = toolId.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const taken = new Set(graph.nodes.map((node) => node.id));

  for (let index = 1; index < 1000; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/**
 * A new node pre-filled with the tool's schema defaults, so dropping a tool on
 * the canvas gives you something runnable rather than a form to fill in.
 */
export function createNode(
  graph: WorkflowGraph,
  tool: ToolDto,
  position: { x: number; y: number },
): WorkflowNode {
  const properties = (tool.inputSchema as { properties?: Record<string, { default?: unknown }> })
    .properties;

  const inputs: WorkflowNode['inputs'] = {};
  for (const [field, property] of Object.entries(properties ?? {})) {
    if (property.default === undefined) continue;
    inputs[field] = { kind: 'literal', value: property.default };
  }

  return {
    id: nextNodeId(graph, tool.id),
    toolId: tool.id,
    label: tool.name,
    position,
    inputs,
  };
}

/**
 * The colour a branch is drawn in.
 *
 * Keyed on the decision so the graph reads at a glance: the green line
 * publishes, the red one stops. An edge listing several decisions takes the
 * tone of the first, which is the one an operator names it by.
 */
function conditionTone(values: readonly string[]): string {
  switch (values[0]) {
    case 'APPROVED':
      return 'var(--color-state-completed)';
    case 'REJECTED':
      return 'var(--color-state-failed)';
    case 'REGENERATE':
      return 'var(--color-signal)';
    case 'CHANGES_REQUESTED':
      return 'var(--color-state-waiting)';
    default:
      return 'var(--color-line-bright)';
  }
}

/** `CHANGES_REQUESTED` is not a label; "changes" is. */
function readableDecision(value: string): string {
  return value.toLowerCase().replace(/_/g, ' ').replace('requested', '').trim();
}
