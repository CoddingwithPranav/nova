import { z } from 'zod';
import {
  artifactIdOf,
  asText,
  credential,
  defineTool,
  fileReferenceList,
  ToolPermanentError,
  ui,
  type ToolContext,
  type ToolDefinition,
} from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  assertAffordable,
  type AIProvider,
  type CompletionRequest,
  type ImageInput,
} from '@homelab/ai-providers';

/**
 * One chat node per registered AI provider, built from one definition.
 *
 * The same argument as `tools/email-send/src/node.ts`: an operator picks one
 * provider deliberately, and each is a different thing to configure and to
 * debug — but everything about *composing a completion* is identical, and
 * building them from one factory is what stops them drifting. Adding a
 * provider is an entry in `AI_PROVIDERS` and a line in the registry; this file
 * does not change.
 *
 * Each node still gets its own id, its own manifest, its own palette entry and
 * its own credential type, so nothing about ADR 0008 is weakened.
 */

/**
 * A file reference from an upstream node, as every file-producing tool here
 * emits it. Parsed leniently — a bare id, `{id}` and `{artifactId}` all appear
 * in graphs written by hand.
 */


export function defineChatNode(provider: AIProvider): ToolDefinition {
  const supportsVision = provider.capabilities.vision;

  const inputSchema = z.object({
    apiKey: credential(provider.id, { label: `${provider.label} account` }),

    model: ui(
      z.string().min(1).describe('Which model answers. Only free models are offered by default.'),
      {
        control: 'searchable-select',
        // Scoped to the credential above: a model list is a property of an
        // account, not of this tool, and for a catalogue that turns over as
        // fast as these do a list baked in at build time is wrong within weeks.
        optionsSource: `${provider.id}-models`,
        optionsParams: { credentialId: 'apiKey' },
      },
    ),

    system: ui(z.string().max(20_000).optional().describe('Sets the behaviour, not the task'), {
      control: 'textarea',
    }),

    /**
     * Accepts anything, not just a string.
     *
     * The common wiring is an upstream node's output bound straight in — a
     * search's `results` array, a reader's markdown, a transform's object.
     * Demanding a string would put a conversion node in every workflow for no
     * benefit, and pretty-printed JSON is something a model reads perfectly
     * well — unlike `String(value)`, which turns an array of results into
     * `[object Object],[object Object]`.
     */
    prompt: ui(z.unknown().default('').describe('The task, or any upstream output'), {
      control: 'textarea',
    }),

    temperature: z
      .number()
      .min(0)
      .max(2)
      .default(0.7)
      .describe('Lower is more literal; higher is more inventive'),

    maxOutputTokens: z
      .number()
      .int()
      .min(1)
      .max(32_000)
      .default(2048)
      .describe('Hard ceiling on the length of the answer'),

    responseFormat: ui(
      z.enum(['text', 'json']).default('text').describe('Ask for prose, or for a JSON object'),
      { control: 'select' },
    ),

    jsonSchema: ui(z.string().optional().describe('Optional JSON Schema the answer must match'), {
      control: 'json',
      language: 'json',
      showWhen: { field: 'responseFormat', equals: ['json'] },
    }),

    ...(supportsVision
      ? {
          images: fileReferenceList({
            kinds: ['IMAGE'],
            label: 'Images',
            describe: 'Images for a vision model — chosen here, uploaded, or bound from an upstream node',
            max: 8,
          }).optional(),
        }
      : {}),

    /**
     * The money switch.
     *
     * Off by default, and enforced in `execute` rather than only in the
     * dropdown — a graph can be written by hand, imported, or one day composed
     * by an agent, none of which go through a config panel. See
     * `model-tier.ts` for why `unknown` is refused even when this is on.
     */
    allowPaid: z
      .boolean()
      .default(false)
      .describe('Permit a model that is not free. Unverified models are still refused.'),
  });

  const outputSchema = z.object({
    text: z.string(),
    model: z.string(),
    provider: z.string(),
  });

  return defineTool({
    id: `ai.${provider.id}`,
    name: provider.label,
    version: '1.0.0',
    description: `Generate text with ${provider.label}. Free models only, unless you say otherwise.`,
    category: 'ai',
    inputSchema,
    outputSchema,

    // No VRAM: the model runs on someone else's machine. Declaring GPU here
    // would make this node queue behind local work it does not compete with.
    timeoutMs: 180_000,
    retry: { attempts: 3, backoffMs: 3000 },
    idempotent: true,
    node: { icon: 'Sparkles', brand: provider.id },

    async healthCheck() {
      // Never a live call: this runs on a 60-second interval for every
      // registered tool, and probing six providers a minute would spend a free
      // tier on health checks. A credential's own Test button is where a real
      // probe belongs.
      return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
    },

    async execute(input, ctx) {
      const parsed = input as z.infer<typeof inputSchema> & { images?: unknown[] };
      const credentials = await ctx.credentials.get(parsed.apiKey, provider.id);

      const started = Date.now();
      const tier = await assertAffordable(provider, parsed.model, parsed.allowPaid, {
        http: ctx.http,
        credentials: { ...credentials },
        signal: ctx.signal,
      });

      const images = await resolveImages(parsed.images ?? [], ctx);

      const request: CompletionRequest = {
        model: parsed.model,
        prompt: asText(parsed.prompt),
        ...(parsed.system ? { system: parsed.system } : {}),
        temperature: parsed.temperature,
        maxOutputTokens: parsed.maxOutputTokens,
        ...(parsed.responseFormat === 'json' ? { responseFormat: 'json' as const } : {}),
        ...(parsed.responseFormat === 'json' && parsed.jsonSchema
          ? { jsonSchema: parseJsonSchema(parsed.jsonSchema) }
          : {}),
        ...(images.length > 0 ? { images } : {}),
      };

      await ctx.reportProgress(20, `Asking ${provider.label}`);
      const response = await provider.complete(request, {
        http: ctx.http,
        credentials: { ...credentials },
        signal: ctx.signal,
      });

      return toolResult(
        { text: response.text, model: response.model, provider: response.provider },
        {
          metadata: {
            tier,
            finishReason: response.finishReason ?? null,
            requestedModel: parsed.model,
            // Providers do substitute. Recording both is what makes "why did
            // this cost money" answerable after the fact.
            answeredModel: response.model,
          },
          metrics: {
            latencyMs: Date.now() - started,
            ...(response.usage?.inputTokens === undefined
              ? {}
              : { inputTokens: response.usage.inputTokens }),
            ...(response.usage?.outputTokens === undefined
              ? {}
              : { outputTokens: response.usage.outputTokens }),
          },
        },
      );
    },
  }) as ToolDefinition;
}

/**
 * Turns upstream image artifacts into something a provider will accept.
 *
 * Data URLs rather than links: the alternative is a publicly reachable URL,
 * which would mean this lab hosting its intermediate images on the open
 * internet for a vendor to fetch. Capped hard, because a data URL is base64 in
 * a JSON body and therefore fully resident in memory.
 */
async function resolveImages(references: unknown[], ctx: ToolContext): Promise<ImageInput[]> {
  const MAX_BYTES = 8 * 1024 * 1024;
  const images: ImageInput[] = [];

  for (const reference of references) {
    const artifactId = artifactIdOf(reference);
    if (!artifactId) continue;

    const artifact = await ctx.readArtifact(artifactId);
    if (artifact.bytes > MAX_BYTES) {
      artifact.stream.destroy();
      throw new ToolPermanentError(
        `"${artifact.filename}" is ${Math.round(artifact.bytes / 1024 / 1024)} MB, over the 8 MB limit for an image sent to a model.`,
        undefined,
        { remediation: 'Resize it with the Thumbnail node before this one.' },
      );
    }

    const chunks: Buffer[] = [];
    for await (const chunk of artifact.stream) chunks.push(chunk as Buffer);
    const base64 = Buffer.concat(chunks).toString('base64');
    images.push({ url: `data:${artifact.mimeType};base64,${base64}`, mimeType: artifact.mimeType });
  }

  return images;
}

function parseJsonSchema(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    throw new ToolPermanentError('The JSON Schema on this node is not valid JSON', undefined, {
      remediation: 'Fix the schema, or switch the response format back to text.',
    });
  }
}

/**
 * Re-exported rather than defined here.
 *
 * `asText` moved into `@homelab/tool-sdk` when the gateway's chat nodes needed
 * the same conversion: a tool may not depend on another tool package, and two
 * copies of "what does a bound object look like in a prompt" would drift.
 */
export { asText };
