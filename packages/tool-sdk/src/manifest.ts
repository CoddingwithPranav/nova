import type {
  ToolNodeConfig,
  ToolResources,
  ToolRetryPolicy,
  ToolTriggerConfig,
  ToolSocialConfig,
} from '@homelab/shared';
import type { AnyTool } from './tool.js';
import { toJsonSchema } from './json-schema.js';

/**
 * Resolution of a tool definition into its complete manifest.
 *
 * Everything downstream — the API's tool DTO, the node palette, the
 * scheduler's reservation, the worker's timeout and retry budget — reads the
 * manifest, never the raw definition. Defaults therefore live in exactly one
 * place, and a tool only declares what differs from them
 * (docs/tool-manifest.md).
 */

/** Five minutes: long enough for a model load, short enough to notice a hang. */
export const DEFAULT_TIMEOUT_MS = 300_000;

export const DEFAULT_RETRY: ToolRetryPolicy = { attempts: 3, backoffMs: 2000 };

/**
 * A tool that declares nothing reserves nothing and is admitted immediately.
 * That is the right default: most tools are HTTP calls, and making them
 * queue behind a budget they do not need would be a needless bottleneck.
 */
export const NO_RESOURCES: ToolResources = {
  cpuCores: 0,
  memoryMb: 0,
  gpu: false,
  vramMb: 0,
  concurrency: 0,
  pool: null,
  lane: null,
};

export interface ToolManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  category: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  resources: ToolResources;
  timeoutMs: number;
  retry: ToolRetryPolicy;
  idempotent: boolean;
  node: ToolNodeConfig;
  /** Null for an ordinary tool. */
  trigger: ToolTriggerConfig | null;
  /** True when the orchestrator must park the run rather than enqueue a job. */
  approval: boolean;
  /** The tool's part in social publishing, or null. */
  social: ToolSocialConfig | null;
}

export function resolveResources(tool: AnyTool): ToolResources {
  const declared = tool.resources;
  if (!declared) return NO_RESOURCES;

  const vramMb = Math.max(0, declared.vramMb ?? 0);
  return {
    cpuCores: Math.max(0, declared.cpuCores ?? 0),
    memoryMb: Math.max(0, declared.memoryMb ?? 0),
    // Asking for VRAM implies asking for the GPU, so the two cannot disagree.
    gpu: declared.gpu ?? vramMb > 0,
    vramMb,
    concurrency: Math.max(0, Math.floor(declared.concurrency ?? 0)),
    pool: declared.pool ?? null,
    lane: declared.pool ? (declared.lane ?? null) : null,
  };
}

export function resolveRetry(tool: AnyTool): ToolRetryPolicy {
  return {
    attempts: clampInt(tool.retry?.attempts ?? DEFAULT_RETRY.attempts, 1, 10),
    backoffMs: Math.max(0, tool.retry?.backoffMs ?? DEFAULT_RETRY.backoffMs),
  };
}

export function resolveTimeout(tool: AnyTool): number {
  const declared = tool.timeoutMs;
  return declared && declared > 0 ? declared : DEFAULT_TIMEOUT_MS;
}

export function resolveNodeConfig(tool: AnyTool): ToolNodeConfig {
  return {
    label: tool.node?.label ?? tool.name,
    icon: tool.node?.icon ?? 'Box',
    brand: tool.node?.brand ?? null,
    brandField: tool.node?.brandField ?? null,
    hidden: tool.node?.hidden ?? false,
  };
}

/** The full manifest, JSON-safe and ready to serialise to any consumer. */
export function resolveToolManifest(tool: AnyTool): ToolManifest {
  return {
    id: tool.id,
    name: tool.name,
    version: tool.version,
    description: tool.description,
    category: tool.category,
    inputSchema: toJsonSchema(tool.inputSchema),
    outputSchema: toJsonSchema(tool.outputSchema),
    resources: resolveResources(tool),
    timeoutMs: resolveTimeout(tool),
    retry: resolveRetry(tool),
    // Conservative default: a tool must opt *out* of being retried, so a new
    // tool with a side effect is never silently duplicated by an oversight.
    idempotent: tool.idempotent ?? true,
    node: resolveNodeConfig(tool),
    trigger: tool.trigger
      ? {
          kind: tool.trigger.kind,
          payloadField: tool.trigger.payloadField,
          // A trigger that could sit mid-graph would run after something else
          // had already started the run, which is a contradiction.
          mustBeRoot: tool.trigger.mustBeRoot ?? true,
        }
      : null,
    approval: tool.approval ?? false,
    social: tool.social ?? null,
  };
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}
