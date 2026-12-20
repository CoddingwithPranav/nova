import { z } from 'zod';
import { asText, defineTool, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  normaliseSources,
  pollGatewayJob,
  resolveGateway,
  submitOrResume,
  type GatewayResearchJob,
} from '@homelab/gateway-providers';
import {
  gatewayCredentialField,
  gatewayMetadata,
  RESEARCH_TOOL_TIMEOUT_MS,
  sourceSchema,
  unprobedHealth,
} from './common.js';

/**
 * Deep research: a plan, minutes of browsing, and a report with a bibliography.
 *
 * **Gemini is the only provider here, and that is the whole point.** It has a
 * genuine research mode — an async job on the gateway, submitted then polled.
 * The node used to also offer ChatGPT, Qwen and Google AI Mode, none of which
 * has a `/v1/research` route: they were a one-pass web search wearing the word
 * "research". Now that the lab's text generation lives on Antigravity, that
 * one-pass shape is `antigravity.chat` with web search turned on, which says
 * what it is. What is left here is the thing nothing else in the lab does.
 *
 * Antigravity is deliberately *not* a second option on this node. A tool
 * declares one resource pool for every run of it (`resourcesFor` in the
 * worker's scheduler loop resolves the lane per input, never the pool), and
 * the gateway and Antigravity are different pools with different outage
 * watchers. A provider dropdown spanning both would make this node claim a
 * gateway slot to do Antigravity's work, and park on the wrong outage.
 */

/** The three aliases Gemini's request schema accepts. Nothing else works. */
const GEMINI_MODELS = ['gemini-pro', 'gemini-flash', 'gemini-flash-lite'] as const;

const inputSchema = z.object({
  topic: ui(
    z.unknown().default('').describe('What to research. May be bound from an upstream node.'),
    {
      control: 'textarea',
      placeholder: 'How have EU battery-passport rules changed since 2025, and who is affected?',
    },
  ),
  model: ui(
    z
      .enum(GEMINI_MODELS)
      .default('gemini-pro')
      .describe('Which Gemini tier writes the report. Pro is the one worth waiting for.'),
    { control: 'select' },
  ),
  researchTimeout: ui(
    z
      .number()
      .int()
      .min(1)
      .max(60)
      .optional()
      .describe(
        'How long Gemini may spend before giving up. Unset uses the gateway default of 15 minutes.',
      ),
    { control: 'duration', unit: 'm' },
  ),
  // No conversation id: this route has no conversation to continue.
  credentialId: gatewayCredentialField,
});

const outputSchema = z.object({
  /** Markdown, with the numbered sources below referenced from it. */
  report: z.string(),
  title: z.string().nullable(),
  sources: z.array(sourceSchema),
  provider: z.string(),
  model: z.string(),
  chatId: z.string().nullable(),
});

/** Minutes in the field, seconds in the gateway's schema (30…7200). */
function timeoutSeconds(minutes: number | undefined): number | null {
  if (minutes === undefined) return null;
  return Math.min(7200, Math.max(30, Math.round(minutes * 60)));
}

async function research(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const gateway = await resolveGateway(ctx, input.credentialId);
  const topic = asText(input.topic).trim();
  if (topic === '') {
    throw new ToolPermanentError('There is nothing to research — the topic is empty.', undefined, {
      remediation: 'Type a topic, or bind it to an upstream node that produced one.',
    });
  }
  const startedAt = Date.now();

  const seconds = timeoutSeconds(input.researchTimeout);

  await ctx.reportProgress(5, 'Commissioning the report');
  // Or resumed: a quarter-hour report an earlier attempt commissioned is
  // collected, not commissioned twice — see `submitOrResume`.
  const submitted = await submitOrResume<GatewayResearchJob>(ctx, gateway, {
    wrapper: 'gemini',
    path: '/v1/research',
    body: {
      prompt: topic,
      model: input.model,
      ...(seconds === null ? {} : { timeout: seconds }),
    },
    label: 'Deep research',
  });
  const jobId = submitted.jobId;

  const finished = await pollGatewayJob<GatewayResearchJob>(ctx, gateway, {
    wrapper: 'gemini',
    path: '/v1/research',
    jobId,
    // The node's own budget is always a little more than the gateway's, so the
    // gateway is the one that gives up and it is the one that says why.
    timeoutMs: (seconds === null ? 900 : seconds) * 1000 + 120_000,
    label: 'Deep research',
    // The plan's title arrives long before the report does, which is the only
    // useful thing to show during a fifteen-minute wait.
    describe: (job) => (job as GatewayResearchJob).title ?? null,
    failureRemediation:
      "Raise this node's research timeout, or check the Gemini account still has Deep Research quota for today. A retry restarts the whole report and spends the quota again.",
  });

  const report = (finished.report ?? '').trim();
  if (report === '') {
    throw new ToolPermanentError(
      `Gemini finished research job ${jobId} without a report.`,
      undefined,
      { remediation: 'The account may have run out of Deep Research quota for today. The gateway response is kept in this node\'s metadata.' },
    );
  }

  await ctx.reportProgress(100, 'Report ready');

  const sources = normaliseSources(finished.sources);
  return toolResult(
    {
      report,
      title: finished.title ?? null,
      sources,
      provider: 'gemini',
      model: input.model,
      // This route has no conversation to continue.
      chatId: null,
    },
    {
      metadata: gatewayMetadata({
        provider: 'gemini',
        route: 'POST /gemini/v1/research',
        account: finished.account ?? submitted.account,
        gatewayJobId: jobId,
        model: input.model,
        // The report itself is the output; the job minus it is what is kept.
        response: { ...finished, report: `(${report.length} chars, see output)` },
        extra: {
          sources: sources.length,
          ...(finished.title ? { title: finished.title } : {}),
          ...(finished.eta ? { eta: finished.eta } : {}),
          ...(seconds === null ? {} : { timeoutSeconds: seconds }),
        },
      }),
      metrics: { characters: report.length, gatewayMs: Date.now() - startedAt },
    },
  );
}

export const researchTool = defineTool({
  id: 'apiwrapper.research',
  name: 'Deep Research',
  description:
    "Researches a topic and returns a written report with its sources, using Gemini's Deep Research mode — a plan, minutes of browsing, a bibliography.",
  version: '2.0.0',
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: RESEARCH_TOOL_TIMEOUT_MS,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: false,
  // One provider now, so the lane is fixed rather than read off the input.
  resources: { pool: 'api-wrapper', lane: 'gemini' },
  healthCheck: unprobedHealth,
  node: { icon: 'Telescope', brand: 'gemini' },
  execute: research,
});
