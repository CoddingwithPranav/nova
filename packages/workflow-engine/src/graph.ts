import { credentialFieldsOf } from '@homelab/shared';
import { normalizePath } from './json-tree.js';
import type { WorkflowGraph, WorkflowNode } from '@homelab/shared';

/**
 * Graph structure: adjacency, ordering, reachability, and validation.
 *
 * Everything here is pure. The engine must be testable without a database, a
 * queue, or a single registered tool — that separation is what keeps §46 true
 * (the engine never learns what a tool does).
 */

export interface GraphIndex {
  nodesById: Map<string, WorkflowNode>;
  /** node id → ids of its direct predecessors. */
  predecessors: Map<string, string[]>;
  /** node id → ids of its direct successors. */
  successors: Map<string, string[]>;
}

export function indexGraph(graph: WorkflowGraph): GraphIndex {
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  const predecessors = new Map<string, string[]>();
  const successors = new Map<string, string[]>();

  for (const node of graph.nodes) {
    predecessors.set(node.id, []);
    successors.set(node.id, []);
  }

  for (const edge of graph.edges) {
    // Dangling edges are reported by validateGraph; ignore them here so that
    // indexing a partially-edited graph in the editor never throws.
    if (!nodesById.has(edge.source) || !nodesById.has(edge.target)) continue;
    if (edge.source === edge.target) continue;
    predecessors.get(edge.target)?.push(edge.source);
    successors.get(edge.source)?.push(edge.target);
  }

  return { nodesById, predecessors, successors };
}

/** Every node reachable by following edges forward from `startIds`, exclusive. */
export function descendants(index: GraphIndex, startIds: readonly string[]): Set<string> {
  return traverse(index.successors, startIds);
}

/** Every node that can reach `startIds` by following edges forward, exclusive. */
export function ancestors(index: GraphIndex, startIds: readonly string[]): Set<string> {
  return traverse(index.predecessors, startIds);
}

function traverse(adjacency: Map<string, string[]>, startIds: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...startIds];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    for (const next of adjacency.get(current) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(next);
    }
  }

  return seen;
}

/**
 * Kahn's algorithm. Returns the node ids in a valid execution order, or the
 * ids caught in a cycle when no such order exists.
 */
export function topologicalOrder(
  index: GraphIndex,
): { ok: true; order: string[] } | { ok: false; cycle: string[] } {
  const indegree = new Map<string, number>();
  for (const [id, preds] of index.predecessors) indegree.set(id, preds.length);

  const ready = [...indegree.entries()]
    .filter(([, degree]) => degree === 0)
    .map(([id]) => id)
    .sort();
  const order: string[] = [];

  while (ready.length > 0) {
    const current = ready.shift();
    if (current === undefined) break;
    order.push(current);

    for (const next of index.successors.get(current) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }

  if (order.length === index.nodesById.size) return { ok: true, order };

  const cycle = [...index.nodesById.keys()].filter((id) => !order.includes(id));
  return { ok: false, cycle };
}

// ─── Validation ──────────────────────────────────────────────────────────────

export interface GraphProblem {
  /** Which node the problem belongs to, so the editor can highlight it. */
  nodeId?: string;
  edgeId?: string;
  field?: string;
  message: string;
}

/**
 * What `validateGraph` needs to know about a tool. Deliberately a structural
 * type rather than the ToolDto: the engine is validated in tests against
 * hand-written stubs, with no dependency on the registry.
 */
export interface ToolShape {
  id: string;
  /** JSON Schema of the tool's input. */
  inputSchema: Record<string, unknown>;
  /** JSON Schema of the tool's output. */
  outputSchema: Record<string, unknown>;
  enabled?: boolean;
  /** Present only on a tool that starts a run. */
  trigger?: TriggerShape | null;
}

/**
 * Everything that would make a graph unrunnable, reported at once rather than
 * one failure at a time — a save should tell you about all four broken nodes,
 * not make you fix them serially.
 */
export interface TriggerShape {
  kind: string;
  mustBeRoot: boolean;
}

export interface ValidateGraphOptions {
  /**
   * The credentials that actually exist, by id.
   *
   * Absent means "do not check" — the engine stays usable without a vault, and
   * a caller that cannot enumerate credentials gets no false problems. Supplied
   * by the API on every save and every run, which is what makes a node with a
   * missing credential red in the editor *and* refused before the run starts.
   */
  credentials?: ReadonlyMap<string, { type: string; name?: string }>;
}

export function validateGraph(
  graph: WorkflowGraph,
  toolsById: ReadonlyMap<string, ToolShape>,
  options: ValidateGraphOptions = {},
): GraphProblem[] {
  const problems: GraphProblem[] = [];
  const index = indexGraph(graph);

  const seenIds = new Set<string>();
  for (const node of graph.nodes) {
    if (seenIds.has(node.id)) {
      problems.push({ nodeId: node.id, message: `Duplicate node id "${node.id}"` });
    }
    seenIds.add(node.id);

    const tool = toolsById.get(node.toolId);
    if (!tool) {
      problems.push({ nodeId: node.id, message: `Unknown tool "${node.toolId}"` });
      continue;
    }
    if (tool.enabled === false) {
      problems.push({ nodeId: node.id, message: `Tool "${node.toolId}" is disabled` });
    }
  }

  // ─── Trigger rules ─────────────────────────────────────────────────────────
  //
  // A trigger starts a run. Anything upstream of it would have to run *before*
  // the thing that started the run, which is a contradiction rather than an
  // unusual graph — so it is refused at save time rather than producing a run
  // that deadlocks or silently skips the trigger.
  const triggerNodes = graph.nodes.filter((node) => toolsById.get(node.toolId)?.trigger);

  for (const node of triggerNodes) {
    const trigger = toolsById.get(node.toolId)?.trigger;
    if (trigger?.mustBeRoot && (index.predecessors.get(node.id)?.length ?? 0) > 0) {
      problems.push({
        nodeId: node.id,
        message:
          'A trigger starts the workflow, so nothing can run before it — remove its incoming connection',
      });
    }
  }

  // More than one trigger of the same kind is ambiguous: one webhook URL feeds
  // one node, and one schedule fires one entry point.
  const byKind = new Map<string, string[]>();
  for (const node of triggerNodes) {
    const kind = toolsById.get(node.toolId)?.trigger?.kind ?? '';
    byKind.set(kind, [...(byKind.get(kind) ?? []), node.id]);
  }
  for (const [kind, nodeIds] of byKind) {
    if (nodeIds.length > 1) {
      for (const nodeId of nodeIds) {
        problems.push({
          nodeId,
          message: `This workflow has ${nodeIds.length} ${kind.toLowerCase()} triggers — keep one and delete the rest`,
        });
      }
    }
  }

  for (const edge of graph.edges) {
    if (!index.nodesById.has(edge.source)) {
      problems.push({ edgeId: edge.id, message: `Edge source "${edge.source}" is not a node` });
    }
    if (!index.nodesById.has(edge.target)) {
      problems.push({ edgeId: edge.id, message: `Edge target "${edge.target}" is not a node` });
    }
    if (edge.source === edge.target) {
      problems.push({ edgeId: edge.id, message: 'A node cannot connect to itself' });
    }

    // A condition names values of the source's `decision` output. Checked here
    // so a typo is a red mark in the editor rather than a branch that silently
    // never fires — which is the failure mode of any routing rule that is not
    // validated: everything looks wired and nothing ever goes that way.
    if (edge.when && edge.when.length > 0) {
      const source = index.nodesById.get(edge.source);
      const tool = source ? toolsById.get(source.toolId) : undefined;
      if (tool) {
        const allowed = decisionValuesOf(tool.outputSchema);
        if (allowed === null) {
          problems.push({
            edgeId: edge.id,
            message: `"${source?.toolId}" does not produce a decision, so this connection cannot be conditional`,
          });
        } else {
          for (const value of edge.when) {
            if (!allowed.includes(value)) {
              problems.push({
                edgeId: edge.id,
                message: `"${source?.toolId}" never decides "${value}" — it can be ${allowed.join(', ')}`,
              });
            }
          }
        }
      }
    }
  }

  const sorted = topologicalOrder(index);
  if (!sorted.ok) {
    problems.push({
      message: `The graph has a cycle through: ${sorted.cycle.join(' → ')}`,
    });
    // Binding checks below assume a DAG; stop here rather than report noise.
    return problems;
  }

  for (const node of graph.nodes) {
    const tool = toolsById.get(node.toolId);
    if (!tool) continue;

    const inputProperties = propertiesOf(tool.inputSchema);
    const requiredInputs = requiredOf(tool.inputSchema);
    const upstream = ancestors(index, [node.id]);

    for (const required of requiredInputs) {
      const supplied = node.inputs[required];
      // A required field with no literal and no binding cannot be filled at
      // run time, so it is a save-time error rather than a run-time surprise.
      if (!supplied) {
        problems.push({
          nodeId: node.id,
          field: required,
          message: `"${required}" is required but not set`,
        });
      }
    }

    for (const requirement of credentialFieldsOf(tool.inputSchema)) {
      const supplied = node.inputs[requirement.field];

      if (supplied?.kind === 'binding' || supplied?.kind === 'list') {
        // A credential id arriving from an upstream node's output would let a
        // running workflow choose which secret to use. That is a privilege
        // escalation shape, not a convenience — a credential is always chosen
        // at design time by a person.
        problems.push({
          nodeId: node.id,
          field: requirement.field,
          message: `"${requirement.field}" must be a credential you choose here, not a value from another node`,
        });
        continue;
      }

      // Nothing chosen. Required-and-absent is already reported by the
      // required-inputs loop above, and reporting it here too would put two
      // problems on one field; optional-and-absent is simply fine.
      const chosen = supplied?.kind === 'literal' ? supplied.value : undefined;
      if (typeof chosen !== 'string' || chosen.length === 0) continue;

      // Without a credential map there is nothing to check against, and
      // guessing would turn every save into a false alarm.
      if (!options.credentials) continue;

      const found = options.credentials.get(chosen);
      if (!found) {
        problems.push({
          nodeId: node.id,
          field: requirement.field,
          message: `This node's ${requirement.credentialType} credential no longer exists — choose one in Settings → Integrations`,
        });
        continue;
      }
      if (found.type !== requirement.credentialType) {
        problems.push({
          nodeId: node.id,
          field: requirement.field,
          message: `"${requirement.field}" needs a ${requirement.credentialType} credential, but ${found.name ?? 'the one selected'} is a ${found.type} credential`,
        });
      }
    }

    for (const [field, binding] of Object.entries(node.inputs)) {
      if (inputProperties.length > 0 && !inputProperties.includes(field)) {
        problems.push({
          nodeId: node.id,
          field,
          message: `"${field}" is not an input of ${node.toolId}`,
        });
      }
      if (binding.kind === 'literal') continue;

      // A list is checked item by item, under the same rules. Every reference
      // in it is a reference like any other, and letting one skip validation
      // because it is inside an array is how a graph passes a save and fails
      // halfway through a run.
      const references =
        binding.kind === 'list'
          ? binding.items.filter(
              (item): item is { kind: 'binding'; fromNode: string; path: string } =>
                item.kind === 'binding',
            )
          : [binding];

      for (const reference of references) {
        if (!index.nodesById.has(reference.fromNode)) {
          problems.push({
            nodeId: node.id,
            field,
            message: `"${field}" reads from node "${reference.fromNode}", which does not exist`,
          });
          continue;
        }
        if (!upstream.has(reference.fromNode)) {
          // Reading from a node that is not an ancestor means the value may not
          // exist yet when this node runs — the most common way to build a graph
          // that fails halfway through.
          problems.push({
            nodeId: node.id,
            field,
            message: `"${field}" reads from "${reference.fromNode}", which does not run before this node — connect them`,
          });
          continue;
        }

        const source = toolsById.get(index.nodesById.get(reference.fromNode)?.toolId ?? '');
        if (source && !hasOutputPath(source.outputSchema, reference.path)) {
          problems.push({
            nodeId: node.id,
            field,
            message: `"${reference.path}" is not part of ${source.id}'s output`,
          });
        }
      }
    }
  }

  return problems;
}

// ─── JSON Schema helpers ─────────────────────────────────────────────────────

function propertiesOf(schema: Record<string, unknown>): string[] {
  const properties = schema['properties'];
  return isRecord(properties) ? Object.keys(properties) : [];
}

function requiredOf(schema: Record<string, unknown>): string[] {
  const required = schema['required'];
  return Array.isArray(required) ? required.filter((entry) => typeof entry === 'string') : [];
}

/**
 * Whether a dot path exists in a JSON Schema. Unknown shapes (additional
 * properties, unions, recursion) are accepted rather than rejected: refusing a
 * path we simply cannot see would block legitimate graphs, and the run-time
 * resolver reports a genuinely missing value anyway.
 */
export function hasOutputPath(schema: Record<string, unknown>, path: string): boolean {
  let current: Record<string, unknown> | undefined = schema;

  for (const segment of normalizePath(path).split('.').filter(Boolean)) {
    if (!current) return true;

    // An index or a wildcard steps into the array's element schema. Treating
    // either as a property name would look it up in `properties`, find
    // nothing, and reject a path that resolves perfectly well at run time —
    // which is what used to make `files.0.url` unbindable.
    if (segment === '*' || /^\d+$/.test(segment)) {
      const items: unknown = current['items'];
      current = isRecord(items) ? items : undefined;
      continue;
    }

    const properties: unknown = current['properties'];
    if (!isRecord(properties)) return true;
    const next: unknown = properties[segment];
    if (next === undefined) return false;
    current = isRecord(next) ? next : undefined;
  }

  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The values a tool's `decision` output can take, or null if it has none.
 *
 * Read from the tool's own JSON Schema rather than a list kept beside it, so a
 * node that gains a decision — or renames one — is routable immediately and
 * cannot drift from what it actually emits (ADR 0008).
 */
export function decisionValuesOf(outputSchema: Record<string, unknown>): string[] | null {
  const properties = outputSchema['properties'];
  if (typeof properties !== 'object' || properties === null) return null;

  const decision = (properties as Record<string, unknown>)['decision'];
  if (typeof decision !== 'object' || decision === null) return null;

  const values = (decision as { enum?: unknown }).enum;
  if (!Array.isArray(values)) return null;

  const strings = values.filter((value): value is string => typeof value === 'string');
  return strings.length > 0 ? strings : null;
}
