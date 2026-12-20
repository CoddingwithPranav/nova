import { z } from 'zod';
import { credential, defineTool, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { AI_PROVIDERS, aiProvider, approximateTokens, trimToTokens } from '@homelab/ai-providers';
import { buildSystemPrompt, buildUserPrompt } from './prompt.js';

/**
 * Summarise text with a hosted model.
 *
 * API-based on purpose: the lab is resource-constrained, and a local model
 * would claim VRAM the scheduler has to ration for the tools that genuinely
 * need it. The provider abstraction means adding a local backend later is a
 * provider entry, not a rewrite of this node.
 */

const providerIds = AI_PROVIDERS.map((provider) => provider.id) as [string, ...string[]];

const inputSchema = z.object({
  /**
   * Accepts anything, not just a string.
   *
   * The common wiring is an upstream node's output bound straight in — a
   * search's `results` array, an HTTP response's `json`, a file's extracted
   * text. Demanding a string would mean every one of those needed a
   * conversion node in between, which is friction for no benefit: turning a
   * value into text for a language model is unambiguous.
   */
  text: ui(
    z.unknown().default('').describe('The text to summarise, or any upstream output'),
    { control: 'textarea' },
  ),

  provider: ui(
    z.enum(providerIds).default(providerIds[0]).describe('Which model provider to use'),
    { control: 'select' },
  ),

  apiKey: credential('groq', { label: 'AI provider' }),

  model: ui(
    z
      .string()
      .min(1)
      .default('openai/gpt-oss-120b')
      .describe('Which model to use'),
    { control: 'searchable-select', optionsSource: 'ai-models' },
  ),

  length: ui(
    z.enum(['sentence', 'short', 'medium', 'long']).default('short').describe('How long'),
    { control: 'select' },
  ),

  style: ui(
    z
      .enum(['paragraph', 'bullets', 'key-points', 'executive', 'eli5'])
      .default('paragraph')
      .describe('How to shape it'),
    { control: 'select' },
  ),

  language: ui(
    z.string().max(40).optional().describe('Write the summary in this language'),
    { control: 'searchable-select', optionsSource: 'languages' },
  ),

  focus: z.string().max(300).optional().describe('What the summary should pay attention to'),

  temperature: z
    .number()
    .min(0)
    .max(1)
    .default(0.3)
    .describe('Lower is more literal; higher is more interpretive'),

  maxInputTokens: z
    .number()
    .int()
    .min(500)
    .max(120_000)
    .default(60_000)
    .describe('Trim the input to fit this many tokens'),
});

const outputSchema = z.object({
  summary: z.string(),
  /** True when the input was too long and was cut to fit. */
  truncated: z.boolean(),
  model: z.string(),
  provider: z.string(),
});

export const aiSummarizeTool = defineTool({
  id: 'ai.summarize',
  name: 'AI Summarize',
  version: '1.0.0',
  description: 'Summarise text with a hosted model. Length, style and language are configurable.',
  category: 'ai',
  inputSchema,
  outputSchema,

  // No VRAM: the model runs on someone else's machine. Declaring GPU here would
  // make this node queue behind local work it does not compete with.
  timeoutMs: 180_000,
  retry: { attempts: 3, backoffMs: 3000 },
  idempotent: true,
  node: { icon: 'Sparkles', brand: 'groq' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const provider = aiProvider(input.provider);
    if (!provider) {
      throw new ToolPermanentError(`No AI provider "${input.provider}" is registered`);
    }

    const source = asText(input.text).trim();
    if (!source) {
      // Failing here rather than asking the model to summarise nothing: the
      // model would happily invent something, and the invention would be
      // invisible to everything downstream.
      throw new ToolPermanentError('There is no text to summarise', undefined, {
        remediation:
          'Bind this node\'s "text" input to an upstream node that produces text, or type some in.',
      });
    }

    const { text, trimmed } = trimToTokens(source, input.maxInputTokens);
    if (trimmed) {
      ctx.logger.warn('Input trimmed to fit the model context', {
        originalTokens: approximateTokens(source),
        maxInputTokens: input.maxInputTokens,
      });
    }

    const credentials = await ctx.credentials.get(input.apiKey, provider.id);

    ctx.logger.info('Summarising', {
      provider: provider.id,
      model: input.model,
      length: input.length,
      style: input.style,
      inputTokens: approximateTokens(text),
    });

    const completion = await provider.complete(
      {
        model: input.model,
        system: buildSystemPrompt({
          length: input.length,
          style: input.style,
          language: input.language,
          focus: input.focus,
        }),
        prompt: buildUserPrompt(text, trimmed),
        temperature: input.temperature,
      },
      { http: ctx.http, credentials, signal: ctx.signal },
    );

    return toolResult(
      {
        summary: completion.text.trim(),
        truncated: trimmed,
        model: completion.model,
        provider: completion.provider,
      },
      {
        metadata: {
          provider: provider.label,
          model: completion.model,
          finishReason: completion.finishReason,
          inputTruncated: trimmed,
          ...completion.detail,
        },
        metrics: {
          ...(completion.usage?.inputTokens === undefined
            ? {}
            : { inputTokens: completion.usage.inputTokens }),
          ...(completion.usage?.outputTokens === undefined
            ? {}
            : { outputTokens: completion.usage.outputTokens }),
          summaryChars: completion.text.trim().length,
          sourceChars: source.length,
        },
      },
    );
  },
});

export default aiSummarizeTool;

/**
 * Renders any bound value as text for the model.
 *
 * Strings pass through untouched. Everything else is pretty-printed JSON,
 * which a language model reads perfectly well and which — unlike
 * `String(value)` — does not turn an array of search results into
 * "[object Object],[object Object]".
 */
export function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    // A circular structure is not worth failing a summary over.
    return String(value);
  }
}
