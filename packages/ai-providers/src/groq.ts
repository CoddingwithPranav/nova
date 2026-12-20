import { type ModelDefinition, NO_CAPABILITIES } from '@homelab/shared';
import {
  fetchModelList,
  openAiCompatibleComplete,
  type OpenAiCompatibleConfig,
} from './openai-compatible.js';
import type { AIProvider, CompletionRequest, CompletionResponse, ProviderCtx } from './provider.js';

/**
 * Groq.
 *
 * The wire format is OpenAI's, so everything but the base URL and the model
 * list lives in `openai-compatible.ts` — including the error classification,
 * which is the part most worth having in one place.
 *
 * **Tier.** Groq publishes no per-model price on its free tier: the allowance
 * is account-wide (Whisper 20 RPM / 2 000 RPD; the chat models 30 RPM /
 * 1 000 RPD as of 2026-08-28), and every listed model is reachable inside it.
 * So every model here is `free`, and what an operator can exhaust is the
 * account, not the model.
 */

const CHAT_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const MODELS_ENDPOINT = 'https://api.groq.com/openai/v1/models';

const VERIFIED_AT = '2026-08-28';

const MODELS: readonly ModelDefinition[] = [
  // `llama-3.3-70b-versatile` and `llama-3.1-8b-instant` were removed on
  // 2026-08-28 after a live check against a real account: Groq's /models
  // endpoint no longer returns either, and requests for them fail with "The
  // model ... does not exist or you do not have access to it".
  //
  // Groq's public model page still lists them as production, so the docs are
  // not the authority here — the account's own /models response is. That is
  // the whole reason `listModels` exists and why this seed is only a fallback.
  {
    id: 'openai/gpt-oss-120b',
    label: 'GPT-OSS 120B',
    tier: 'free',
    contextTokens: 128_000,
    capabilities: { ...NO_CAPABILITIES, reasoning: true, json: true, streaming: true },
    verifiedAt: VERIFIED_AT,
  },
  {
    id: 'openai/gpt-oss-20b',
    label: 'GPT-OSS 20B',
    tier: 'free',
    contextTokens: 128_000,
    capabilities: { ...NO_CAPABILITIES, reasoning: true, json: true, streaming: true },
    verifiedAt: VERIFIED_AT,
  },
  {
    id: 'qwen/qwen3.6-27b',
    label: 'Qwen3.6 27B',
    tier: 'free',
    contextTokens: 128_000,
    capabilities: { ...NO_CAPABILITIES, reasoning: true, json: true, streaming: true },
    verifiedAt: VERIFIED_AT,
  },
  {
    id: 'groq/compound-mini',
    label: 'Compound Mini — fastest',
    tier: 'free',
    contextTokens: 128_000,
    capabilities: { ...NO_CAPABILITIES, json: true, streaming: true },
    verifiedAt: VERIFIED_AT,
  },
];

const CONFIG: OpenAiCompatibleConfig = {
  providerId: 'groq',
  label: 'Groq',
  endpoint: CHAT_ENDPOINT,
  headers: (credentials) => ({ authorization: `Bearer ${credentials['apiKey'] ?? ''}` }),
};

export const groqProvider: AIProvider = {
  id: 'groq',
  label: 'Groq',
  documentationUrl: 'https://console.groq.com/docs',
  pricingUrl: 'https://groq.com/pricing',
  capabilities: { chat: true, reasoning: true, vision: false, json: true, streaming: true },
  discovery: 'keyed',
  models: MODELS,

  async complete(request: CompletionRequest, context: ProviderCtx): Promise<CompletionResponse> {
    return openAiCompatibleComplete(CONFIG, request, context, tierOf(request.model));
  },

  async listModels(context: ProviderCtx): Promise<ModelDefinition[]> {
    // Groq's listing needs a key and carries no pricing, so discovery adds
    // *availability* — which models this account can actually reach today —
    // and nothing about cost. Anything not in the seed is therefore `free`
    // like the rest of the account-wide tier, but without a `verifiedAt`,
    // because nothing verified it.
    const entries = await fetchModelList(MODELS_ENDPOINT, context, {
      authorization: `Bearer ${context.credentials['apiKey'] ?? ''}`,
    });

    return entries
      .filter((entry) => typeof entry['id'] === 'string')
      .map((entry): ModelDefinition => {
        const id = entry['id'] as string;
        const seeded = MODELS.find((model) => model.id === id);
        if (seeded) return seeded;
        const context_window = entry['context_window'];
        return {
          id,
          label: id,
          tier: 'free',
          ...(typeof context_window === 'number' ? { contextTokens: context_window } : {}),
          capabilities: { ...NO_CAPABILITIES, json: true, streaming: true },
        };
      });
  },
};

function tierOf(modelId: string): ModelDefinition['tier'] {
  return MODELS.find((model) => model.id === modelId)?.tier ?? 'free';
}
