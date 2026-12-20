import { z } from 'zod';
import { defineTool, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';

/**
 * Starts a workflow when an HTTP request arrives.
 *
 * A trigger is an ordinary tool. It runs as an ordinary Job, through admission
 * and the queue like everything else, and its `execute` simply publishes the
 * payload the request carried. That costs one no-op job per run and buys a
 * complete absence of special cases: the binding picker, graph validation,
 * cancellation, the run view and the log trail all work on it unchanged
 * (docs/triggers.md, ADR 0005).
 *
 * The URL, its secret and its signature policy live on a `WebhookEndpoint` row,
 * not in the graph — so an exported workflow carries no credential and an
 * import does not inherit a live, publicly reachable endpoint.
 */

const inputSchema = z.object({
  /**
   * Written by the orchestrator from `WorkflowRun.triggerPayload`. Hidden in
   * the editor: it is filled at run time, not configured.
   */
  payload: ui(z.unknown().optional().describe('Filled in by the incoming request'), {
    control: 'json',
  }),

  requiredFields: ui(
    z
      .array(z.string().max(80))
      .max(30)
      .default([])
      .describe('Dot paths the request body must contain, e.g. "customer.email"'),
    { control: 'json', placeholder: '["customer.email", "orderId"]' },
  ),
});

/**
 * The shape a downstream node binds to.
 *
 * `body` is `unknown` because a webhook's payload is whatever the caller sends.
 * That is not a gap: `hasOutputPath` accepts a path into a schema it cannot see
 * into, so `body.customer.email` validates at save time and resolves at run
 * time, with a genuinely missing value reported by the resolver.
 */
const outputSchema = z.object({
  body: z.unknown(),
  headers: z.record(z.string(), z.string()),
  query: z.record(z.string(), z.string()),
  method: z.string(),
  path: z.string(),
  receivedAt: z.string(),
});

interface WebhookPayload {
  body?: unknown;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  method?: string;
  path?: string;
  receivedAt?: string;
}

export const webhookTriggerTool = defineTool({
  id: 'trigger.webhook',
  name: 'Webhook',
  version: '1.0.0',
  description: 'Starts this workflow when an HTTP request arrives at its URL.',
  category: 'trigger',
  inputSchema,
  outputSchema,

  timeoutMs: 10_000,
  // Never retried: the payload is already in hand, so a second attempt would
  // do exactly what the first did.
  retry: { attempts: 1, backoffMs: 0 },
  idempotent: true,
  node: { icon: 'Webhook' },
  trigger: { kind: 'WEBHOOK', payloadField: 'payload', mustBeRoot: true },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const payload = (input.payload ?? {}) as WebhookPayload;

    const missing = input.requiredFields.filter((path) => !hasPath(payload.body, path));
    if (missing.length > 0) {
      // Failing here rather than three nodes later, when something binds to a
      // field that was never sent and the error names a resolver instead of
      // the request.
      throw new ToolPermanentError(
        `The request body is missing required field(s): ${missing.join(', ')}`,
        undefined,
        {
          remediation:
            'Either the caller sent a different shape, or the required fields on this node are wrong.',
        },
      );
    }

    const received = payload.receivedAt ?? new Date().toISOString();
    ctx.logger.info('Webhook received', {
      method: payload.method ?? 'POST',
      path: payload.path ?? '',
      // Never the body: a webhook payload is arbitrary third-party data and
      // routinely contains personal information or tokens.
      fields: isRecord(payload.body) ? Object.keys(payload.body).length : 0,
    });

    return toolResult(
      {
        body: payload.body ?? null,
        headers: payload.headers ?? {},
        query: payload.query ?? {},
        method: payload.method ?? 'POST',
        path: payload.path ?? '',
        receivedAt: received,
      },
      {
        metadata: { method: payload.method ?? 'POST', receivedAt: received },
      },
    );
  },
});

/** Dot-path presence, matching how bindings read a value. */
function hasPath(source: unknown, path: string): boolean {
  let current = source;
  for (const segment of path.split('.')) {
    if (!isRecord(current) && !Array.isArray(current)) return false;
    current = (current as Record<string, unknown>)[segment];
    if (current === undefined) return false;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export default webhookTriggerTool;
