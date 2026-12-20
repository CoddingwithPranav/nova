import type { ToolManifest } from '@homelab/tool-sdk';

/**
 * Which calls Nova may make without asking when the operator has turned on
 * *Run harmless tools without asking* (`nova.autoApproveSafe`).
 *
 * Harmless means nothing leaves the lab in the operator's name and nothing
 * scarce is spent: no publishing, deleting or emailing, no pooled quota (the
 * AI gateway's browser accounts, Kaggle's GPU hours), no fetching a URL the
 * model chose, and no paid model. What is left — the time, the weather, a web
 * search, a text answer, the local image and speech tools — is the bulk of
 * what a conversation asks for, and a card in front of each was the friction.
 * Everything else still asks; `nova.autoApprove` is still the switch for all.
 */

/** Kinds of tool that act outward or spend: never without asking. */
const SENSITIVE_CATEGORIES = new Set(['publishing', 'communication', 'generation', 'trigger']);

/** Pools that are scarce: a gateway account's browser session, a Kaggle GPU. */
const SCARCE_POOLS = new Set(['api-wrapper', 'kaggle']);

/**
 * Tools that pass the rules above and still should not: an arbitrary request,
 * a URL the model picked, YouTube's 100-a-day search bucket, a paid-tier TTS
 * quota, a person's approval.
 */
const SENSITIVE_TOOLS = new Set(['http.request', 'browser.screenshot', 'youtube.research', 'tts.gemini', 'approval.request']);

export function isLowRiskTool(manifest: Pick<ToolManifest, 'id' | 'category' | 'resources' | 'social'>, args?: unknown): boolean {
  if (manifest.social) return false;
  if (SENSITIVE_CATEGORIES.has(manifest.category)) return false;
  if (manifest.resources.pool && SCARCE_POOLS.has(manifest.resources.pool)) return false;
  if (SENSITIVE_TOOLS.has(manifest.id)) return false;
  // A model the operator pays for is spending, whatever the tool.
  if ((args as { allowPaid?: unknown } | null | undefined)?.allowPaid === true) return false;
  return true;
}

/**
 * Whether one of Nova's spending calls is harmless: one low-risk tool, or a
 * new graph made only of them. A saved automation, a retry and an outside
 * MCP tool always ask — what they will do is not in front of the gate.
 */
export function isLowRiskCall(
  name: string,
  args: unknown,
  manifestOf: (toolId: string) => Pick<ToolManifest, 'id' | 'category' | 'resources' | 'social'> | null,
): boolean {
  const record = (args ?? {}) as Record<string, unknown>;
  if (name === 'run_tool') {
    const manifest = typeof record['toolId'] === 'string' ? manifestOf(record['toolId']) : null;
    return manifest !== null && isLowRiskTool(manifest, record['input']);
  }
  if (name === 'run_workflow') {
    if (record['workflowId']) return false;
    const nodes = Array.isArray(record['nodes']) ? (record['nodes'] as Array<Record<string, unknown>>) : [];
    return (
      nodes.length > 0 &&
      nodes.every((node) => {
        const manifest = typeof node['toolId'] === 'string' ? manifestOf(node['toolId']) : null;
        return manifest !== null && isLowRiskTool(manifest, node['inputs']);
      })
    );
  }
  return false;
}
