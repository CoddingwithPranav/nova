import { z } from 'zod';
import { toolSocialConfigSchema } from './social.js';

export const toolHealthStatusSchema = z.enum(['HEALTHY', 'DEGRADED', 'UNAVAILABLE', 'UNKNOWN']);
export type ToolHealthStatus = z.infer<typeof toolHealthStatusSchema>;

export const toolHealthSchema = z.object({
  status: toolHealthStatusSchema,
  message: z.string().optional(),
  checkedAt: z.iso.datetime(),
});
export type ToolHealth = z.infer<typeof toolHealthSchema>;

/**
 * What a tool needs while it runs. The scheduler reserves exactly this much
 * against the lab's declared budget before the tool is allowed to start, so a
 * number here is a promise the tool is expected to keep
 * (docs/resource-requirements.md).
 */
export const toolResourcesSchema = z.object({
  cpuCores: z.number().nonnegative(),
  memoryMb: z.number().nonnegative(),
  gpu: z.boolean(),
  vramMb: z.number().nonnegative(),
  /**
   * How many jobs of this tool may hold a reservation at once. 0 means no cap.
   *
   * The other four dimensions describe *this machine*. This one does not: it
   * exists for a tool whose real constraint is somewhere else — a Kaggle
   * account that allows a couple of concurrent notebook sessions, an API with
   * a per-key limit. Those cannot be expressed as CPU or VRAM, and without
   * this the scheduler would happily admit twenty of them because the local
   * budget is untouched.
   */
  concurrency: z.number().int().nonnegative(),
  /**
   * A named pool of remote workers this tool draws one slot from, or null.
   *
   * `concurrency` caps a tool against *itself*; a pool caps a family of tools
   * against a shared remote resource, and hands the admitted job a specific
   * member of it. The pool name is a credential type, so its members are the
   * credentials of that type with `poolSlots > 0` — which is what makes "add a
   * second Kaggle account" a row in Settings rather than a code change
   * (docs/adr/0018).
   *
   * The scheduler writes the chosen credential onto the lease, and the worker
   * hands it to the tool as `ctx.assignedCredentialId`.
   */
  pool: z.string().nullable(),
  /**
   * Which *lane* of the pool this tool draws from, or null for a pool with
   * none.
   *
   * One credential can front several independent capacities at once: an AI
   * gateway runs a Flow render and a Gemini track together but never two Flow
   * renders, and a single slot count on the credential would have to be the
   * smallest of them. A lane is a named slot count per credential
   * (`poolLanes` on the row), and the scheduler counts `pool:lane` as its own
   * pool. A lane the credential does not name falls back to `poolSlots`
   * (docs/adr/0021).
   */
  lane: z.string().nullable(),
});
export type ToolResources = z.infer<typeof toolResourcesSchema>;

/**
 * The key the scheduler counts a pooled tool under — the pool alone, or
 * `pool:lane`. Null for a tool that needs no pool.
 */
export function poolKeyOf(resources: Pick<ToolResources, 'pool' | 'lane'>): string | null {
  // Truthiness, not `!== null`: a resources object that has been through
  // JSON, or built by code predating pools, carries `undefined` here.
  if (!resources.pool) return null;
  return resources.lane ? `${resources.pool}:${resources.lane}` : resources.pool;
}

/** The two halves of a pool key. */
export function splitPoolKey(key: string): { pool: string; lane: string | null } {
  const at = key.indexOf(':');
  if (at === -1) return { pool: key, lane: null };
  return { pool: key.slice(0, at), lane: key.slice(at + 1) || null };
}

export const toolRetryPolicySchema = z.object({
  attempts: z.number().int().min(1).max(10),
  backoffMs: z.number().int().nonnegative(),
});
export type ToolRetryPolicy = z.infer<typeof toolRetryPolicySchema>;

/**
 * Presentation for the automation node. Only appearance — a node never carries
 * behaviour, which is what keeps §6's "register once" promise true
 * (docs/node-generation.md).
 */
export const toolNodeConfigSchema = z.object({
  label: z.string(),
  /** lucide-react icon name. Unknown names fall back to a generic glyph. */
  icon: z.string(),
  /**
   * The vendor this tool talks to, as a brand mark id the dashboard knows —
   * the same vocabulary `CREDENTIAL_TYPES` uses. Null for a tool that fronts
   * no vendor, which then falls back to `icon`.
   */
  brand: z.string().nullable(),
  /**
   * For a node that picks its vendor from a dropdown: the input field whose
   * value is itself a brand id. Resolved by `resolveNodeBrand`.
   */
  brandField: z.string().nullable(),
  /** Registered and runnable, but kept out of the node palette. */
  hidden: z.boolean(),
});
export type ToolNodeConfig = z.infer<typeof toolNodeConfigSchema>;

/**
 * A tool that starts a run rather than doing work inside one.
 *
 * The dashboard uses this to mark the node as a trigger in the palette and to
 * stop it being wired downstream of anything; the engine uses it to enforce
 * that a trigger is a graph root (docs/triggers.md).
 */
export const toolTriggerConfigSchema = z.object({
  kind: z.enum(['WEBHOOK', 'SCHEDULE', 'MANUAL', 'EVENT']),
  /** Which input field receives the run's trigger payload. */
  payloadField: z.string(),
  mustBeRoot: z.boolean(),
});
export type ToolTriggerConfig = z.infer<typeof toolTriggerConfigSchema>;

/**
 * What the API exposes about a registered tool — the single discovery surface
 * for the dashboard, the workflow editor, and any future orchestrator.
 *
 * `inputSchema`/`outputSchema` are the tool's Zod schemas converted to JSON
 * Schema: the run form, the node's config panel, and the binding picker are all
 * built from them, so none of the three can drift from what the worker accepts.
 */
export const toolDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  category: z.string(),
  enabled: z.boolean(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()),
  health: toolHealthSchema.nullable(),
  resources: toolResourcesSchema,
  timeoutMs: z.number().int().positive(),
  retry: toolRetryPolicySchema,
  /** False when a retry could duplicate an external side effect (§40). */
  idempotent: z.boolean(),
  node: toolNodeConfigSchema,
  /** Null for an ordinary tool. */
  trigger: toolTriggerConfigSchema.nullable(),
  /**
   * True when this node parks the run and waits for a person.
   *
   * The editor uses it to mark the node in the palette and on the canvas, so a
   * gate is visible in a graph rather than discovered when a run stops.
   */
  approval: z.boolean().default(false),
  /**
   * The tool's part in social publishing, or null. A `publish` tool's
   * completed output is recorded as a published post and its input marked as
   * the run's deliverable; a `stats` tool's output becomes metric snapshots.
   */
  social: toolSocialConfigSchema.nullable().default(null),
});
export type ToolDto = z.infer<typeof toolDtoSchema>;
