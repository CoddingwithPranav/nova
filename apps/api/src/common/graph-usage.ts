import type { PrismaClient } from '@homelab/db';

/**
 * Which saved workflows reference a thing — a tool, or a credential.
 *
 * One implementation for both questions, because both are asked in the same
 * place for the same reason: refusing to switch something off, or naming what
 * will break if it goes. The alternative in use until now was a substring
 * match on the serialised graph, which cannot tell a credential id in the
 * field that names an account from the same characters in a title, and has no
 * way to report *which node* — so the operator was told a workflow was
 * affected and left to find the node themselves.
 *
 * Deliberately tolerant of a graph shape it does not recognise. These
 * functions answer a question asked *about* stored data, often stored by an
 * older version of the editor; a graph that fails to parse must read as "no
 * usage found" rather than throw, because the caller is usually in the middle
 * of deciding whether a delete is safe and an exception there is worse than a
 * miss. `validateGraph` is what holds a graph to its schema, on save and on
 * run.
 */

/** A saved workflow, and the nodes in it that reference what was asked about. */
export interface GraphUsage {
  workflowId: string;
  name: string;
  nodeIds: string[];
}

interface RawNode {
  id: string;
  toolId: string;
  inputs: Record<string, unknown>;
}

/** The nodes of a stored graph, skipping anything without an id and a tool. */
function nodesOf(graph: unknown): RawNode[] {
  if (graph === null || typeof graph !== 'object') return [];
  const nodes = (graph as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodes)) return [];

  const found: RawNode[] = [];
  for (const node of nodes) {
    if (node === null || typeof node !== 'object') continue;
    const { id, toolId, inputs } = node as { id?: unknown; toolId?: unknown; inputs?: unknown };
    if (typeof id !== 'string' || typeof toolId !== 'string') continue;
    found.push({
      id,
      toolId,
      inputs: inputs !== null && typeof inputs === 'object' ? (inputs as Record<string, unknown>) : {},
    });
  }
  return found;
}

/**
 * The value a field holds when it holds one outright.
 *
 * A binding is never a credential — `validateGraph` refuses that outright
 * (ADR 0011) — so only a literal is read. A bare string is accepted because
 * graphs saved before the binding union existed stored one.
 */
function literalOf(binding: unknown): unknown {
  if (typeof binding === 'string') return binding;
  if (binding === null || typeof binding !== 'object') return undefined;
  const { kind, value } = binding as { kind?: unknown; value?: unknown };
  return kind === 'literal' ? value : undefined;
}

/** The ids of the nodes running `toolId`, in graph order. */
export function nodesUsingTool(graph: unknown, toolId: string): string[] {
  return nodesOf(graph)
    .filter((node) => node.toolId === toolId)
    .map((node) => node.id);
}

/**
 * The ids of the nodes naming `credentialId`, in graph order.
 *
 * `credentialFields` answers which of a tool's input fields are
 * credential-typed; a literal on one of those is a reference and the same
 * characters anywhere else are not. Pass it from `credentialFieldsOf` over
 * the tool's manifest input schema.
 */
export function nodesUsingCredential(
  graph: unknown,
  credentialId: string,
  credentialFields: (toolId: string) => ReadonlySet<string>,
): string[] {
  const found: string[] = [];
  for (const node of nodesOf(graph)) {
    const fields = credentialFields(node.toolId);
    if (fields.size === 0) continue;
    for (const field of fields) {
      if (literalOf(node.inputs[field]) === credentialId) {
        found.push(node.id);
        break;
      }
    }
  }
  return found;
}

/**
 * The current version of every saved workflow.
 *
 * One query for both questions. Only the current version is read: an older
 * version naming a tool is history, and refusing an operator's switch because
 * of a graph nothing will run again would make the switch unusable.
 */
export async function loadCurrentGraphs(
  db: PrismaClient,
): Promise<Array<{ workflowId: string; name: string; graph: unknown }>> {
  const workflows = await db.workflow.findMany({
    select: {
      id: true,
      name: true,
      currentVersion: true,
      versions: { select: { version: true, graph: true } },
    },
  });

  const graphs: Array<{ workflowId: string; name: string; graph: unknown }> = [];
  for (const workflow of workflows) {
    const current = workflow.versions.find((version) => version.version === workflow.currentVersion);
    if (!current) continue;
    graphs.push({ workflowId: workflow.id, name: workflow.name, graph: current.graph });
  }
  return graphs;
}

/** Which saved workflows run `toolId`, and at which nodes. */
export async function workflowsUsingTool(db: PrismaClient, toolId: string): Promise<GraphUsage[]> {
  return (await loadCurrentGraphs(db))
    .map(({ workflowId, name, graph }) => ({ workflowId, name, nodeIds: nodesUsingTool(graph, toolId) }))
    .filter((usage) => usage.nodeIds.length > 0);
}

/** Which saved workflows name `credentialId`, and at which nodes. */
export async function workflowsUsingCredential(
  db: PrismaClient,
  credentialId: string,
  credentialFields: (toolId: string) => ReadonlySet<string>,
): Promise<GraphUsage[]> {
  return (await loadCurrentGraphs(db))
    .map(({ workflowId, name, graph }) => ({
      workflowId,
      name,
      nodeIds: nodesUsingCredential(graph, credentialId, credentialFields),
    }))
    .filter((usage) => usage.nodeIds.length > 0);
}
