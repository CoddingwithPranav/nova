import { z } from 'zod';

/**
 * The optional envelope a tool may return instead of a bare output.
 *
 * Some tools know things worth showing that are not part of what downstream
 * nodes bind to: an HTTP status and response headers, a screenshot's
 * dimensions, which model answered and how many tokens it cost. Putting those
 * in the output would pollute the bindable shape — every one of them would
 * appear in the binding picker, and `outputSchema` would stop describing what
 * the node actually produces.
 *
 * So they travel beside it. A tool returns either its plain output, exactly as
 * before, or `{ output, metadata?, metrics?, logs? }`. The worker unwraps the
 * envelope and stores `output` where output has always gone, which is what
 * keeps every existing tool, binding and saved graph working unchanged.
 */

export const nodeLogLineSchema = z.object({
  level: z.enum(['DEBUG', 'INFO', 'WARN', 'ERROR']).default('INFO'),
  message: z.string().max(4000),
  at: z.iso.datetime().optional(),
});
export type NodeLogLine = z.infer<typeof nodeLogLineSchema>;

/**
 * Everything a run view may display beside a node's output. Rendered only
 * where it has content — a tool that returns none of it shows no extra
 * sections rather than three empty ones.
 */
export const nodeResultExtrasSchema = z.object({
  /** Free-form facts about the execution. Shown as a key/value table. */
  metadata: z.record(z.string(), z.unknown()).optional(),
  /** Numbers worth charting or comparing: durations, sizes, counts, costs. */
  metrics: z.record(z.string(), z.number()).optional(),
  /** Lines the tool wants kept with the result, beyond its `ctx.logger` trail. */
  logs: z.array(nodeLogLineSchema).max(200).optional(),
});
export type NodeResultExtras = z.infer<typeof nodeResultExtrasSchema>;

/** What `execute` may return in place of a bare output value. */
export interface ToolResult<T = unknown> extends NodeResultExtras {
  output: T;
}

/**
 * The marker that distinguishes an envelope from an output that merely happens
 * to have an `output` key.
 *
 * Without it, a tool whose genuine output is `{ output: '...' }` — a formatter,
 * a renderer, anything with a field called `output` — would be silently
 * unwrapped and lose its own shape. The explicit marker means the ambiguity
 * cannot arise, and a tool opts in rather than being guessed about.
 */
export const TOOL_RESULT_MARKER = '__toolResult' as const;

/**
 * Wraps an output with its execution detail.
 *
 * ```ts
 * return toolResult(
 *   { status: 200, body },
 *   { metadata: { contentType }, metrics: { durationMs, bytes } },
 * );
 * ```
 */
export function toolResult<T>(output: T, extras: NodeResultExtras = {}): ToolResult<T> {
  return { [TOOL_RESULT_MARKER]: true, output, ...extras } as ToolResult<T>;
}

export function isToolResult(value: unknown): value is ToolResult {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as Record<string, unknown>)[TOOL_RESULT_MARKER] === true &&
    'output' in value
  );
}

/**
 * Splits a tool's return value into what downstream nodes bind to and what the
 * run view displays. A bare value passes straight through with no extras, so a
 * tool written before this existed behaves exactly as it did.
 */
export function unwrapToolResult(value: unknown): { output: unknown; extras: NodeResultExtras } {
  if (!isToolResult(value)) return { output: value, extras: {} };

  const parsed = nodeResultExtrasSchema.safeParse({
    ...(value.metadata ? { metadata: value.metadata } : {}),
    ...(value.metrics ? { metrics: value.metrics } : {}),
    ...(value.logs ? { logs: value.logs } : {}),
  });

  // Malformed extras are dropped, never fatal: a mistake in presentation
  // detail must not fail a job whose actual work succeeded.
  return { output: value.output, extras: parsed.success ? parsed.data : {} };
}

/** True when there is anything at all worth rendering. */
export function hasExtras(extras: NodeResultExtras | null | undefined): boolean {
  if (!extras) return false;
  return (
    Object.keys(extras.metadata ?? {}).length > 0 ||
    Object.keys(extras.metrics ?? {}).length > 0 ||
    (extras.logs?.length ?? 0) > 0
  );
}
