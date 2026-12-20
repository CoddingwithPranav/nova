import type { McpCachedTool, McpToolPolicy } from '@homelab/shared';

/**
 * The policy a tool gets before the operator has said anything.
 *
 * `readOnlyHint` earns `auto`: a lookup that needs a confirm card every time
 * is a lookup nobody uses. Everything else asks — including a tool that
 * claims to be read-only *and* destructive, which is a server contradicting
 * itself, and the direction nothing happens is the one to fall towards.
 * Annotations are hints from a server the lab does not control (the spec says
 * as much), which is why this is only a default.
 */
export function defaultPolicy(tool: Pick<McpCachedTool, 'annotations'>): McpToolPolicy {
  const hints = tool.annotations;
  if (hints?.readOnlyHint === true && hints.destructiveHint !== true) return 'auto';
  return 'ask';
}

/** The operator's entry if there is one, otherwise the default. */
export function effectivePolicy(
  tool: Pick<McpCachedTool, 'name' | 'annotations'>,
  stored: Readonly<Record<string, McpToolPolicy>>,
): McpToolPolicy {
  return stored[tool.name] ?? defaultPolicy(tool);
}

/**
 * Applies a panel edit. `'*'` sets every listed tool, then any named entries
 * in the same edit override it — "switch everything off except search" is one
 * request.
 */
export function mergePolicy(
  stored: Readonly<Record<string, McpToolPolicy>>,
  edit: Readonly<Record<string, McpToolPolicy>>,
  tools: readonly Pick<McpCachedTool, 'name'>[],
): Record<string, McpToolPolicy> {
  const next: Record<string, McpToolPolicy> = { ...stored };
  const all = edit['*'];
  if (all) for (const tool of tools) next[tool.name] = all;
  for (const [name, policy] of Object.entries(edit)) if (name !== '*') next[name] = policy;
  return next;
}
