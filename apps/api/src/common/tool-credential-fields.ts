import { toolRegistry } from '@homelab/tool-registry';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { credentialFieldsOf } from '@homelab/shared';

/**
 * Which of a tool's input fields name a credential.
 *
 * Read from the tool's own manifest, so a tool that adds an account field gets
 * one here without anything else changing — the same property that makes the
 * run form and the node inspector generated rather than written.
 *
 * Memoised: the registry is fixed for the life of the process, and the callers
 * ask once per node of every saved graph.
 */
const cache = new Map<string, ReadonlySet<string>>();

export function credentialFieldsFor(toolId: string): ReadonlySet<string> {
  const cached = cache.get(toolId);
  if (cached) return cached;

  const tool = toolRegistry.get(toolId);
  const fields = new Set(
    tool ? credentialFieldsOf(resolveToolManifest(tool).inputSchema).map((field) => field.field) : [],
  );
  cache.set(toolId, fields);
  return fields;
}

/**
 * A graph with every required account field it left empty filled by the lab's
 * one account of that type — the rule the run form's credential picker and
 * Nova's `resolveInputs` already follow. A field with several accounts, or
 * none, stays empty for the operator: guessing between channels is not ours.
 *
 * Built-in graphs (a topic's narrator, 2026-10-03) cannot name an account id
 * — ids differ between labs — and a required one left empty failed the save.
 */
export function withSoleAccounts<G extends { nodes: Array<{ toolId: string; inputs: Record<string, unknown> }> }>(
  graph: G,
  accountsOfType: (type: string) => readonly string[],
): G {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      const tool = toolRegistry.get(node.toolId);
      if (!tool) return node;
      let inputs = node.inputs;
      for (const { field, credentialType, required } of credentialFieldsOf(resolveToolManifest(tool).inputSchema)) {
        if (!required || inputs[field] !== undefined) continue;
        const accounts = accountsOfType(credentialType);
        if (accounts.length === 1) inputs = { ...inputs, [field]: { kind: 'literal', value: accounts[0] } };
      }
      return inputs === node.inputs ? node : { ...node, inputs };
    }),
  };
}
