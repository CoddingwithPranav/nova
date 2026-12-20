import { z } from 'zod';

/**
 * MCP servers Nova can call tools on (docs/adr/0039).
 *
 * Remote HTTP only — Streamable HTTP, falling back to legacy SSE. The API
 * never spawns a process it was handed, so there is no stdio shape here.
 */

/**
 * What Nova may do with one tool.
 *
 * `ask` puts the call behind the same confirm card as a spend; `auto` runs it
 * without one; `off` keeps it out of the model's sight entirely. The default
 * comes from the server's annotations, which are hints from a server the lab
 * does not trust — the operator's choice always wins.
 */
export const MCP_TOOL_POLICIES = ['off', 'ask', 'auto'] as const;
export type McpToolPolicy = (typeof MCP_TOOL_POLICIES)[number];

export const MCP_AUTH_MODES = ['none', 'headers', 'oauth'] as const;
export type McpAuthMode = (typeof MCP_AUTH_MODES)[number];

/** A tool as the last `tools/list` described it, cached on the server row. */
export const mcpCachedToolSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  annotations: z
    .object({
      title: z.string().optional(),
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
      idempotentHint: z.boolean().optional(),
      openWorldHint: z.boolean().optional(),
    })
    .optional(),
});
export type McpCachedTool = z.infer<typeof mcpCachedToolSchema>;

export const MCP_SERVER_STATUSES = ['ready', 'needs_auth', 'error', 'disabled', 'unknown'] as const;
export type McpServerStatus = (typeof MCP_SERVER_STATUSES)[number];

export const mcpServerSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  enabled: z.boolean(),
  auth: z.enum(MCP_AUTH_MODES),
  /** Header names only; values are sealed in the vault and never returned. */
  headerNames: z.array(z.string()),
  status: z.enum(MCP_SERVER_STATUSES),
  transport: z.string().nullable(),
  lastError: z.string().nullable(),
  tools: z.array(
    mcpCachedToolSchema.extend({
      policy: z.enum(MCP_TOOL_POLICIES),
      /** The name the model sees: `mcp_<server>_<tool>`. */
      exposedAs: z.string(),
    }),
  ),
  toolsAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type McpServerDto = z.infer<typeof mcpServerSchema>;

/** At most this many MCP tools reach a turn. Past it, switch some off. */
export const MCP_MAX_TOOLS_PER_TURN = 40;

const serverName = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/, 'Letters, digits, spaces, dots, dashes and underscores');

export const createMcpServerSchema = z.object({
  name: serverName,
  url: z.url({ protocol: /^https?$/ }),
  /** Omitted means detect: try without, and switch to OAuth on a challenge. */
  auth: z.enum(MCP_AUTH_MODES).optional(),
  headers: z.record(z.string().min(1).max(100), z.string().max(4_000)).optional(),
});
export type CreateMcpServer = z.infer<typeof createMcpServerSchema>;

export const updateMcpServerSchema = z.object({
  name: serverName.optional(),
  url: z.url({ protocol: /^https?$/ }).optional(),
  enabled: z.boolean().optional(),
  auth: z.enum(MCP_AUTH_MODES).optional(),
  /** Replaces the stored set; an empty string value keeps that header's stored value. */
  headers: z.record(z.string().min(1).max(100), z.string().max(4_000)).optional(),
  /** Per tool; `'*'` sets every tool the server lists. */
  toolPolicy: z.record(z.string(), z.enum(MCP_TOOL_POLICIES)).optional(),
});
export type UpdateMcpServer = z.infer<typeof updateMcpServerSchema>;

/** What adding, testing or refreshing a server came to. */
export type McpConnectOutcome =
  | { kind: 'ready'; server: McpServerDto; latencyMs: number }
  | { kind: 'needs_auth'; server: McpServerDto; authorizeUrl: string }
  | { kind: 'error'; server: McpServerDto; message: string };
