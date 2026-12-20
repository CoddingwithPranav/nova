import { AI_PROVIDERS } from '@homelab/ai-providers';
import type { ToolDefinition } from '@homelab/tool-sdk';
import { defineChatNode } from './node.js';

export { defineChatNode, asText } from './node.js';

/**
 * One chat node per registered provider, built from one factory.
 *
 * Derived from `AI_PROVIDERS` rather than listed, so another provider is an
 * entry there and a line in `packages/tool-registry` — and never an edit here.
 * Each still resolves to its own `ToolDefinition` with its own stable id, its
 * own manifest and its own palette entry, so nothing about ADR 0008 is
 * loosened: the nodes are still derived from tool definitions, and the tool
 * definitions are still the only description of them.
 */
export const chatNodes: readonly ToolDefinition[] = AI_PROVIDERS.map(defineChatNode);
