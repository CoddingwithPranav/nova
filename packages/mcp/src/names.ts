import { createHash } from 'node:crypto';

/**
 * The name a model sees for an MCP tool: `mcp_<server>_<tool>`.
 *
 * Gemini accepts `[A-Za-z0-9_.:-]`, starting with a letter or underscore, at
 * most 64 characters; the other providers behind Antigravity are stricter
 * still, so this keeps to `[A-Za-z0-9_]`. An MCP tool name is free text by
 * the spec (`github/create-issue`, `search.web`), so it is folded rather than
 * trusted, and a name that had to be cut keeps a short hash of the original
 * so two long names never fold onto one.
 *
 * Never parsed back: `routeTable` maps exposed name → server and tool, built
 * once per turn, because folding loses information and a reverse parse would
 * guess.
 */
export const MAX_TOOL_NAME = 64;

export function slug(value: string): string {
  const folded = value
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return folded || 'x';
}

export function exposedName(server: string, tool: string): string {
  const full = `mcp_${slug(server)}_${slug(tool)}`;
  if (full.length <= MAX_TOOL_NAME) return full;
  const hash = createHash('sha256').update(`${server}\u0000${tool}`).digest('hex').slice(0, 6);
  return `${full.slice(0, MAX_TOOL_NAME - hash.length - 1)}_${hash}`;
}

export interface Route {
  serverId: string;
  serverName: string;
  tool: string;
  title: string;
}

/**
 * Exposed name → route, refusing collisions.
 *
 * `reserved` is the meta-tools' names: an MCP server that happens to offer
 * `mcp_x_run_tool` must not shadow anything, and two tools that fold to one
 * name are both dropped rather than one silently winning. Returns what was
 * dropped so the panel can say why a tool never appears.
 */
export function routeTable(
  entries: readonly (Route & { exposedAs: string })[],
  reserved: ReadonlySet<string>,
): { routes: Map<string, Route>; collisions: string[] } {
  const seen = new Map<string, number>();
  for (const entry of entries) seen.set(entry.exposedAs, (seen.get(entry.exposedAs) ?? 0) + 1);

  const routes = new Map<string, Route>();
  const collisions: string[] = [];
  for (const { exposedAs, ...route } of entries) {
    if (reserved.has(exposedAs) || (seen.get(exposedAs) ?? 0) > 1) {
      collisions.push(exposedAs);
      continue;
    }
    routes.set(exposedAs, route);
  }
  return { routes, collisions: [...new Set(collisions)] };
}
