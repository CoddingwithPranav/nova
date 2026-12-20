import { z } from 'zod';
import { defineTool } from '@homelab/tool-sdk';

const inputSchema = z.object({
  data: z.unknown().describe('Anything to inspect — usually bound from an upstream node'),
  label: z.string().max(120).default('Logger').describe('Shown in the run timeline'),
  level: z
    .enum(['DEBUG', 'INFO', 'WARN', 'ERROR'])
    .default('INFO')
    .describe('Log level to record this at'),
  saveArtifact: z
    .boolean()
    .default(false)
    .describe('Also write the value as a downloadable JSON artifact'),
});

const outputSchema = z.object({
  /** The input, unchanged, so the node can sit mid-graph. */
  data: z.unknown(),
  label: z.string(),
  /** Shape summary, useful when the value itself is too large to read. */
  summary: z.string(),
  bytes: z.number().int().nonnegative(),
  artifactId: z.string().nullable().describe('The id of the saved artifact, or null when none was written'),
  loggedAt: z.string(),
});

/** Enough to see the shape of a payload without flooding the timeline. */
const MAX_INLINE_CHARS = 4000;

/**
 * The debugging node.
 *
 * Drops between any two nodes and records what is flowing through, then passes
 * the value on untouched — so inserting it never changes what the rest of the
 * workflow receives. This is the tool you reach for when a binding resolves to
 * something you did not expect (§20, docs/logging.md).
 */
export const loggerTool = defineTool({
  id: 'logger',
  name: 'Logger',
  version: '1.0.0',
  description: 'Records the value passing through it and passes it on unchanged.',
  category: 'utility',
  inputSchema,
  outputSchema,

  timeoutMs: 10_000,
  // Nothing here can half-succeed, so a retry is always safe.
  retry: { attempts: 1, backoffMs: 0 },
  node: { icon: 'ScrollText' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const serialised = stringify(input.data);
    const truncated =
      serialised.length > MAX_INLINE_CHARS
        ? `${serialised.slice(0, MAX_INLINE_CHARS)}… (${serialised.length} chars total)`
        : serialised;

    // The logger's meta goes through the SDK's redaction pass like any other,
    // so binding a credential into this node does not leak it to the trail.
    ctx.logger[levelMethod(input.level)](`${input.label}: ${truncated}`, {
      workflowRunId: ctx.workflowRunId,
      nodeId: ctx.nodeId,
    });
    await ctx.reportProgress(60, `${input.label}: ${describe(input.data)}`);

    let artifactId: string | null = null;
    if (input.saveArtifact) {
      const stored = await ctx.saveArtifact(Buffer.from(serialised, 'utf8'), {
        filename: `${slug(input.label)}.json`,
        kind: 'JSON',
        mimeType: 'application/json',
        metadata: { label: input.label },
      });
      artifactId = stored.id;
    }

    await ctx.reportProgress(100, 'Logged');

    return {
      data: input.data,
      label: input.label,
      summary: describe(input.data),
      bytes: Buffer.byteLength(serialised, 'utf8'),
      artifactId,
      loggedAt: new Date().toISOString(),
    };
  },
});

function levelMethod(level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'): 'debug' | 'info' | 'warn' | 'error' {
  return level.toLowerCase() as 'debug' | 'info' | 'warn' | 'error';
}

/** A one-line shape description — what you actually want at a glance. */
function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>);
    return `object{${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ', …' : ''}}`;
  }
  if (typeof value === 'string') return `string(${value.length})`;
  return `${typeof value}(${String(value)})`;
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    // Circular structures reach here; the shape is still worth recording.
    return String(value);
  }
}

function slug(label: string): string {
  const cleaned = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return cleaned || 'logger';
}

export default loggerTool;
