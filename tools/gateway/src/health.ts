import { z } from 'zod';
import { defineTool, FailureCode, ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  gatewayHealth,
  resolveGateway,
  WRAPPERS,
  type GatewayHealth,
  type WrapperPrefix,
} from '@homelab/gateway-providers';
import { gatewayCredentialField, unprobedHealth } from './common.js';

/**
 * Asks the gateway what it can do right now, before anything is spent on it.
 *
 * A content workflow is fifteen minutes of generation behind one signed-in
 * browser, and the failure that most often ends it — an account signed out
 * overnight — is one the gateway can report in two seconds. This node is the
 * first node of every content template for that reason: it reads `/health`
 * and each provider's account roster (integration.md §A8), and fails the run
 * up front, naming the provider and the sign-in, when a provider the graph
 * needs is not usable. Nothing here spends quota: `/health` is the keep-alive's
 * cached view and the rosters are static reads.
 *
 * `require` is what turns it from a report into a gate. Left empty it never
 * fails, and the output is still there to bind or read.
 */

const inputSchema = z.object({
  require: z
    .array(z.enum(['gemini', 'flow', 'chatgpt', 'qwen']))
    .default([])
    .describe(
      'Providers this workflow needs. The run fails here, in seconds, if any is signed out or has no usable account — rather than fifteen minutes in.',
    ),
  minimumFlowCredits: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe(
      'Fail when Flow reports fewer credits than this across its accounts. 0 does not check. Every Flow render and image costs credits. Reading them makes this node take minutes, since the gateway opens each account\'s project page; an unreadable balance does not fail the run.',
    ),
  credentialId: gatewayCredentialField,
});

const providerStateSchema = z.object({
  name: z.string(),
  ready: z.boolean(),
  signedOut: z.boolean(),
  usable: z.number(),
  accounts: z.number(),
  detail: z.string().nullable(),
});

const outputSchema = z.object({
  ok: z.boolean(),
  /** One line per provider — "Gemini: 2 ready · Flow: 1 ready (143 credits)". */
  summary: z.string(),
  providers: z.object({
    gemini: providerStateSchema,
    flow: providerStateSchema,
    chatgpt: providerStateSchema,
    qwen: providerStateSchema,
  }),
  flowCredits: z.number().nullable(),
  checkedAt: z.string(),
});

function summarise(health: GatewayHealth): string {
  return WRAPPERS.map((wrapper) => {
    const state = health.providers[wrapper];
    if (state.signedOut) return `${state.name}: signed out`;
    if (!state.known) return `${state.name}: unknown (${state.detail ?? 'no answer'})`;
    if (!state.ready && state.usable === 0) return `${state.name}: not ready`;
    const credits =
      wrapper === 'flow' && health.flowCredits !== null
        ? ` (${health.flowCredits}${health.flowCreditsComplete ? '' : '+'} credits)`
        : '';
    return `${state.name}: ${state.usable} ready${credits}`;
  }).join(' · ');
}

async function check(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const gateway = await resolveGateway(ctx, input.credentialId);
  await ctx.reportProgress(20, 'Reading the gateway');
  const startedAt = Date.now();
  // Flow's credits cost a browser page per account on the gateway, so they are
  // read only when this node is going to compare them with something.
  const health = await gatewayHealth(ctx, gateway, { flowCredits: input.minimumFlowCredits > 0 });
  const summary = summarise(health);
  ctx.logger.info(`Gateway: ${summary}`);

  // A provider whose roster could not be read is not "not ready" — it is
  // unknown, and asking again is cheap. Transient, so the node's own retries
  // handle a roster read that timed out behind a render.
  const unknown = input.require.filter((wrapper) => !health.providers[wrapper as WrapperPrefix].known);
  if (unknown.length > 0) {
    throw new ToolTransientError(
      `The gateway could not say whether ${unknown.map((wrapper) => health.providers[wrapper as WrapperPrefix].name).join(', ')} is usable: ${unknown.map((wrapper) => health.providers[wrapper as WrapperPrefix].detail ?? 'no answer').join('; ')}`,
      undefined,
      {
        retryAfterMs: 20_000,
        // Coded as an outage: an unreachable gateway reports every provider
        // unknown, and a run that starts while it is down waits at this gate
        // for it to come back rather than failing (docs/adr/0028).
        code: FailureCode.UPSTREAM_DOWN,
        remediation: 'Usually a roster read that timed out while the gateway was busy, or the gateway not running. The run waits here and continues once the gateway answers.',
      },
    );
  }

  const missing = input.require.filter((wrapper) => {
    const state = health.providers[wrapper as WrapperPrefix];
    return state.signedOut || (state.usable === 0 && !state.ready);
  });
  if (missing.length > 0) {
    const named = missing.map((wrapper) => {
      const state = health.providers[wrapper as WrapperPrefix];
      return `${state.name} (${state.signedOut ? 'signed out' : (state.detail ?? 'not ready')})`;
    });
    // Both recover without anyone touching the lab — a sign-in on the gateway
    // machine, or an account's cooldown running out — so the run waits here.
    const signedOut = missing.some((wrapper) => health.providers[wrapper as WrapperPrefix].signedOut);
    throw new ToolPermanentError(`The gateway cannot serve this run: ${named.join(', ')}.`, undefined, {
      code: signedOut ? FailureCode.SIGNED_OUT : FailureCode.UPSTREAM_DOWN,
      remediation:
        'Sign in to the named provider in the browser profile on the gateway machine; the gateway recovers on its own, and this run waits here and continues when it has.',
    });
  }

  if (input.minimumFlowCredits > 0 && health.flowCredits !== null && health.flowCredits < input.minimumFlowCredits) {
    throw new ToolPermanentError(
      `Flow has ${health.flowCredits} credits across its accounts; this workflow asks for at least ${input.minimumFlowCredits}.`,
      undefined,
      { remediation: 'Top up or add a Flow account on the gateway, or lower this node\'s minimum.' },
    );
  }

  await ctx.reportProgress(100, summary);
  const providers = Object.fromEntries(
    WRAPPERS.map((wrapper) => {
      const state = health.providers[wrapper];
      return [
        wrapper,
        {
          name: state.name,
          ready: state.ready,
          signedOut: state.signedOut,
          usable: state.usable,
          accounts: state.accounts.length,
          detail: state.detail,
        },
      ];
    }),
  ) as z.infer<typeof outputSchema>['providers'];

  return toolResult(
    { ok: true, summary, providers, flowCredits: health.flowCredits, checkedAt: health.checkedAt },
    {
      metadata: {
        provider: 'gateway',
        route: 'GET /health + GET /<provider>/v1/accounts',
        services: health.services,
        status: health.status,
        gatewayResponse: health,
      },
      metrics: { gatewayMs: Date.now() - startedAt, flowCredits: health.flowCredits ?? 0 },
    },
  );
}

export const healthTool = defineTool({
  id: 'apiwrapper.health',
  name: 'AI Gateway Check',
  description:
    'Reads which providers the AI gateway can serve right now — signed in, usable accounts, Flow credits — and fails the run up front if one the workflow needs is not.',
  version: '1.0.0',
  category: 'ai',
  inputSchema,
  outputSchema,
  // Flow's cold roster read can take a couple of minutes behind a render.
  timeoutMs: 4 * 60_000,
  retry: { attempts: 3, backoffMs: 10_000 },
  // Reads only; nothing here spends quota, so a repeat is free.
  idempotent: true,
  // No lane: this must run even when every lane is full, because it is what
  // says whether the lanes are worth waiting for. The pool is still named so
  // the scheduler assigns a gateway credential.
  resources: { pool: 'api-wrapper', lane: 'health' },
  healthCheck: unprobedHealth,
  node: { icon: 'HeartPulse', brand: 'api-wrapper' },
  execute: check,
});
