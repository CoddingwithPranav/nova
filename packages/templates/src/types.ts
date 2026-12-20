import type { NodeInputBinding, WorkflowGraph, WorkflowTemplate } from '@homelab/shared';
import { layoutGraph } from '@homelab/workflow-engine';

/**
 * Helpers for writing a template by hand.
 *
 * The contract itself lives in `@homelab/shared` with every other contract;
 * what is here is only the small amount of sugar that keeps a template
 * readable as source rather than as a wall of coordinates and union literals.
 */

/** A node input, as the graph schema's discriminated union. */
export type TemplateInput = NodeInputBinding;

/**
 * Gives every node a placeholder position. The real ones come from
 * `withLayout`, once the edges are known — a template is written nodes first,
 * and a position that depends on the edges cannot be chosen here.
 */
/** A node as a template writes it, before `withLayout` places it. */
export interface TemplateNode {
  id: string;
  toolId: string;
  label?: string;
  /** Minutes to hold the node's Job after its inputs are ready. */
  startDelayMinutes?: number;
  inputs?: Record<string, TemplateInput>;
}

export function laidOut(nodes: TemplateNode[]): WorkflowGraph['nodes'] {
  return nodes.map((node, index) => ({
    ...node,
    position: { x: index * 280, y: 0 },
    inputs: node.inputs ?? {},
  }));
}

/** Edges connecting the given nodes in order. */
export function chain(nodeIds: string[]): Array<{ id: string; source: string; target: string }> {
  return nodeIds.slice(0, -1).map((source, index) => ({
    id: `e${index + 1}`,
    source,
    target: nodeIds[index + 1]!,
  }));
}

/** A literal input value, in the graph's binding union. */
export function value(literal: unknown) {
  return { kind: 'literal' as const, value: literal };
}

/** A binding to an upstream node's output path. */
export function from(nodeId: string, path: string) {
  return { kind: 'binding' as const, fromNode: nodeId, path };
}

/**
 * Several sources assembled into one array field.
 *
 * FFmpeg is what this exists for: replacing a soundtrack needs the video from
 * one node and the audio from another, and no single path yields both. Order is
 * load-bearing — `replaceAudio` takes the video first, and swapping them
 * produces a silent video rather than an error.
 */
export function list(
  ...items: Array<NodeInputBinding & { kind: 'literal' | 'binding' }>
): NodeInputBinding {
  return { kind: 'list', items };
}

/**
 * Lays a template's graph out by its edges: columns by depth, parallel
 * branches on their own rows, conditional branches below the happy path.
 *
 * Every template used to open as one straight line whatever its shape, which
 * for a graph that fans out to four publishers and rejoins at a review was
 * unreadable — the edges crossed back over the nodes they came from.
 */
export function withLayout(template: WorkflowTemplate): WorkflowTemplate {
  return { ...template, graph: laidOutGraph(template.graph) };
}

/** A graph's nodes placed by its edges — `withLayout` for a graph on its own. */
export function laidOutGraph(graph: WorkflowGraph): WorkflowGraph {
  const positions = layoutGraph(
    graph.nodes.map((node) => node.id),
    graph.edges,
  );
  return {
    ...graph,
    nodes: graph.nodes.map((node) => ({
      ...node,
      position: positions.get(node.id) ?? node.position,
    })),
  };
}
