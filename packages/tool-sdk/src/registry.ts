import { toJsonSchema } from './json-schema.js';
import { z } from 'zod';
import type { AnyTool } from './tool.js';
import { ToolInputError } from './tool.js';
import { resolveToolManifest, type ToolManifest } from './manifest.js';

/**
 * The single place tools are looked up.
 *
 * The API imports it read-only (list tools, validate submissions); the worker
 * imports it to execute. One registration point, two consumers — so the two
 * can never disagree about what exists or what it accepts.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, AnyTool>();

  register(tool: AnyTool): this {
    if (this.tools.has(tool.id)) {
      throw new Error(`Duplicate tool id: ${tool.id}`);
    }
    assertValidTool(tool);
    this.tools.set(tool.id, tool);
    return this;
  }

  registerAll(tools: readonly AnyTool[]): this {
    for (const tool of tools) this.register(tool);
    return this;
  }

  has(id: string): boolean {
    return this.tools.has(id);
  }

  get(id: string): AnyTool | undefined {
    return this.tools.get(id);
  }

  /** Throws rather than returning undefined — use where absence is a bug. */
  require(id: string): AnyTool {
    const tool = this.tools.get(id);
    if (!tool) {
      throw new Error(`Unknown tool: ${id}. Registered: ${this.ids().join(', ') || '(none)'}`);
    }
    return tool;
  }

  list(): AnyTool[] {
    return [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  ids(): string[] {
    return [...this.tools.keys()];
  }

  /**
   * The resolved manifest for one tool. This — not the definition — is what
   * every consumer outside the worker reads, so defaults are applied exactly
   * once (docs/tool-manifest.md).
   */
  manifest(id: string): ToolManifest {
    return resolveToolManifest(this.require(id));
  }

  /** Every manifest, in list order. The API's tool discovery response. */
  manifests(): ToolManifest[] {
    return this.list().map((tool) => resolveToolManifest(tool));
  }

  /**
   * Validates a submission against the target tool's own input schema.
   * Called by the API before a Job row is written, so an invalid payload can
   * never reach the queue.
   */
  validateInput(toolId: string, input: unknown): unknown {
    const tool = this.require(toolId);
    const result = tool.inputSchema.safeParse(input);
    if (!result.success) {
      throw new ToolInputError(
        `Invalid input for tool "${toolId}"`,
        z.treeifyError(result.error),
      );
    }
    return result.data;
  }
}

/**
 * Rejects a malformed definition at registration rather than at first use.
 *
 * A tool id ends up in Job rows and in saved workflow graphs, so a bad one is
 * expensive to walk back — the cheapest moment to refuse it is process start.
 */
const TOOL_ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

export function assertValidTool(tool: AnyTool): void {
  const problems: string[] = [];

  if (!TOOL_ID_PATTERN.test(tool.id)) {
    problems.push(
      `id "${tool.id}" must be lowercase alphanumeric, separated by "." or "-" (e.g. "weather.current")`,
    );
  }
  if (!tool.name?.trim()) problems.push('name is required');
  if (!tool.description?.trim()) problems.push('description is required — it is the node subtitle');
  if (!tool.category?.trim()) problems.push('category is required — it groups the node palette');
  if (!/^\d+\.\d+\.\d+$/.test(tool.version)) {
    problems.push(`version "${tool.version}" must be semver, e.g. "1.0.0"`);
  }
  if (typeof tool.execute !== 'function') problems.push('execute must be a function');
  if (typeof tool.healthCheck !== 'function') problems.push('healthCheck must be a function');

  // A social tool's output is read by the worker, not only by the next node,
  // so its shape is part of the contract and checked here rather than found
  // missing after a real post has gone out unrecorded.
  if (tool.social) {
    const field = { publish: 'published', stats: 'posts', delete: 'deleted' }[tool.social.role];
    const properties = (toJsonSchema(tool.outputSchema)['properties'] ?? {}) as Record<string, unknown>;
    if (!(field in properties)) {
      problems.push(
        `a social "${tool.social.role}" tool must return \`${field}\` in its output — the worker records it from there`,
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(`Invalid tool "${tool.id}":\n  - ${problems.join('\n  - ')}`);
  }
}
