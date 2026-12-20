import { STOCK_PROVIDERS } from '@homelab/stock-providers';
import type { ToolDefinition } from '@homelab/tool-sdk';
import { defineStockNode } from './node.js';

export { defineStockNode } from './node.js';

/**
 * One node per stock library, derived from the provider registry.
 *
 * Adding a third library is an entry in `STOCK_PROVIDERS` and a line in
 * `packages/tool-registry`; this file does not change.
 */
export const stockNodes: readonly ToolDefinition[] = STOCK_PROVIDERS.map(defineStockNode);
