import type { WorkflowGraph } from '@homelab/shared';
import type { GraphProblem, ToolShape } from './graph.js';
import { outputPaths } from './resolve.js';

/**
 * A validation problem, with the exact fix — for a model repairing its plan.
 *
 * `validateGraph` says what is wrong in words a person reads in the editor.
 * A model reads those too, and with only the words it guesses: invents
 * another output path, binds from a sibling, re-sends the same graph. This
 * adds the answer the validator already had in hand — the output fields that
 * do exist, the edge that is missing, the upstream node that produces the
 * missing input — so one repair is enough. Pure, like the validator.
 */
export interface ExplainedProblem extends GraphProblem {
  fix?: string;
}

export function explainProblems(
  graph: WorkflowGraph,
  problems: readonly GraphProblem[],
  toolsById: ReadonlyMap<string, ToolShape>,
): ExplainedProblem[] {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  return problems.map((problem) => {
    const fix = fixFor(problem, graph, nodes, toolsById);
    return fix ? { ...problem, fix } : { ...problem };
  });
}

function fixFor(
  problem: GraphProblem,
  graph: WorkflowGraph,
  nodes: Map<string, WorkflowGraph['nodes'][number]>,
  toolsById: ReadonlyMap<string, ToolShape>,
): string | undefined {
  const node = problem.nodeId ? nodes.get(problem.nodeId) : undefined;
  const tool = node ? toolsById.get(node.toolId) : undefined;

  let match = /^Unknown tool "(.+)"$/.exec(problem.message);
  if (match) return `There is no tool "${match[1]}". Call find_tools and use an id it returns.`;

  match = /^"(.+)" is required but not set$/.exec(problem.message);
  if (match && node) {
    const field = match[1]!;
    const producers = graph.nodes
      .filter((other) => other.id !== node.id)
      .filter((other) => outputPaths(toolsById.get(other.toolId)?.outputSchema ?? {}).includes(field))
      .map((other) => other.id);
    return producers.length > 0
      ? `Set "${field}" as a literal, or bind it: {"kind":"binding","fromNode":"${producers[0]}","path":"${field}"} ` +
          `(and make sure an edge runs ${producers[0]} → ${node.id}).`
      : `Set "${field}" as a literal value — no node in this plan produces it.`;
  }

  match = /^"(.+)" is not an input of (.+)$/.exec(problem.message);
  if (match && tool) {
    return `Remove "${match[1]}". ${tool.id} takes: ${inputNames(tool.inputSchema).join(', ') || 'no inputs'}.`;
  }

  match = /^"(.+)" reads from "(.+)", which does not run before this node/.exec(problem.message);
  if (match && node) return `Add the edge {"source":"${match[2]}","target":"${node.id}"}.`;

  match = /^"(.+)" is not part of (.+)'s output$/.exec(problem.message);
  if (match) {
    const source = toolsById.get(match[2]!);
    // The binding picker's own list, so the fix and the editor agree.
    const paths = outputPaths(source?.outputSchema ?? {});
    return paths.length > 0
      ? `${match[2]} outputs: ${paths.slice(0, 25).join(', ')}. Bind to one of those.`
      : `Read ${match[2]}'s output schema with describe_tool and bind to a field it lists.`;
  }

  return undefined;
}

function inputNames(schema: Record<string, unknown> | undefined): string[] {
  const properties = (schema?.['properties'] ?? {}) as Record<string, unknown>;
  return Object.keys(properties);
}
