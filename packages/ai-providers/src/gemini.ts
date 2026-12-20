import { type ModelDefinition, NO_CAPABILITIES } from '@homelab/shared';
import { ToolTransientError } from '@homelab/tool-sdk';
import { openAiCompatibleComplete, type OpenAiCompatibleConfig } from './openai-compatible.js';
import type { AIProvider, CompletionRequest, CompletionResponse, ProviderCtx } from './provider.js';

/**
 * Google AI Studio — Gemini over the API, with a plain key.
 *
 * Chat goes through Gemini's OpenAI-compatible endpoint, so the wire code is
 * the shared one. Discovery and speech are native: `/v1beta/models` answers
 * `{ models: [{ name: "models/…" }] }`, not OpenAI's `{ data }`, and the TTS
 * route (in `tools/tts`) has no OpenAI shape at all.
 *
 * **Tier, verified 2026-09-13 against ai.google.dev/gemini-api/docs/pricing.**
 * Google publishes a per-model "Free tier" column: the Flash family and both
 * Flash TTS models are "Free of charge"; Pro TTS, the image models and Veo are
 * "Not available" on the free tier. A model the pricing page does not list
 * — every preview Google ships between edits of this file — is `unknown`,
 * and the router refuses it until someone reads the page and adds it here.
 */

export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const CHAT_ENDPOINT = `${GEMINI_BASE}/openai/chat/completions`;
const MODELS_ENDPOINT = `${GEMINI_BASE}/models`;

const VERIFIED_AT = '2026-09-13';

/** The header every native Gemini route reads the key from. */
export function geminiHeaders(credentials: Record<string, string>): Record<string, string> {
  return { 'x-goog-api-key': credentials['apiKey'] ?? '' };
}

const CHAT = { ...NO_CAPABILITIES, vision: true, json: true, streaming: true };
const TTS = { ...NO_CAPABILITIES, chat: false, tts: true };

const MODELS: readonly ModelDefinition[] = [
  { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', tier: 'free', contextTokens: 1_048_576, capabilities: { ...CHAT, reasoning: true }, verifiedAt: VERIFIED_AT },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', tier: 'free', contextTokens: 1_048_576, capabilities: CHAT, verifiedAt: VERIFIED_AT },
  { id: 'gemini-3-flash-preview', label: 'Gemini 3 Flash (preview)', tier: 'free', contextTokens: 1_048_576, capabilities: { ...CHAT, reasoning: true }, verifiedAt: VERIFIED_AT },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', tier: 'free', contextTokens: 1_048_576, capabilities: { ...CHAT, reasoning: true }, verifiedAt: VERIFIED_AT },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite', tier: 'free', contextTokens: 1_048_576, capabilities: CHAT, verifiedAt: VERIFIED_AT },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', tier: 'free', contextTokens: 1_048_576, capabilities: { ...CHAT, reasoning: true }, verifiedAt: VERIFIED_AT },
  { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro (preview)', tier: 'paid', contextTokens: 1_048_576, capabilities: { ...CHAT, reasoning: true }, verifiedAt: VERIFIED_AT },

  // Speech. 24 kHz 16-bit mono PCM out, up to 32k tokens in, single or two
  // speakers, style steered by prose in the prompt. Not chat models.
  { id: 'gemini-3.1-flash-tts-preview', label: 'Gemini 3.1 Flash TTS (preview)', tier: 'free', contextTokens: 32_000, capabilities: TTS, verifiedAt: VERIFIED_AT },
  { id: 'gemini-2.5-flash-preview-tts', label: 'Gemini 2.5 Flash TTS (preview)', tier: 'free', contextTokens: 32_000, capabilities: TTS, verifiedAt: VERIFIED_AT },
  { id: 'gemini-2.5-pro-preview-tts', label: 'Gemini 2.5 Pro TTS (preview)', tier: 'paid', contextTokens: 32_000, capabilities: TTS, verifiedAt: VERIFIED_AT },
];

const CONFIG: OpenAiCompatibleConfig = {
  providerId: 'gemini',
  label: 'Gemini',
  endpoint: CHAT_ENDPOINT,
  headers: (credentials) => ({ authorization: `Bearer ${credentials['apiKey'] ?? ''}` }),
  describeError(status, message) {
    if (status === 429) {
      return {
        message: message ?? 'Gemini rate limit',
        remediation: 'The free tier is per project and per day. Wait, or use a second key in another project.',
        transient: true,
      };
    }
    if (status === 400 && /API key not valid/i.test(message ?? '')) {
      return { remediation: 'Check the Gemini credential in Settings → Integrations — the key is not one AI Studio issued.' };
    }
    return undefined;
  },
};

export const geminiProvider: AIProvider = {
  id: 'gemini',
  label: 'Gemini',
  documentationUrl: 'https://ai.google.dev/gemini-api/docs',
  pricingUrl: 'https://ai.google.dev/gemini-api/docs/pricing',
  capabilities: { chat: true, reasoning: true, vision: true, json: true, streaming: true },
  discovery: 'keyed',
  models: MODELS,

  async complete(request: CompletionRequest, context: ProviderCtx): Promise<CompletionResponse> {
    return openAiCompatibleComplete(CONFIG, request, context, tierOf(request.model));
  },

  async listModels(context: ProviderCtx): Promise<ModelDefinition[]> {
    return (await fetchGeminiModels(context)).map(toDefinition);
  },
};

export function tierOf(modelId: string): ModelDefinition['tier'] {
  return MODELS.find((model) => model.id === modelId)?.tier ?? 'unknown';
}

/** A `/v1beta/models` entry, as far as the lab reads it. */
export interface GeminiModelEntry {
  name: string;
  displayName?: string;
  inputTokenLimit?: number;
  supportedGenerationMethods?: string[];
}

/**
 * The key's own model list, every page of it. Google pages by default at
 * fifty; two or three pages is the whole catalogue, and a cap keeps a broken
 * `nextPageToken` from looping.
 */
export async function fetchGeminiModels(context: ProviderCtx): Promise<GeminiModelEntry[]> {
  const entries: GeminiModelEntry[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const url = new URL(MODELS_ENDPOINT);
    url.searchParams.set('pageSize', '100');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const response = await context.http.request(url.toString(), {
      method: 'GET',
      headers: geminiHeaders(context.credentials),
      ...(context.signal ? { signal: context.signal } : {}),
      timeoutMs: 15_000,
      maxResponseBytes: 8 * 1024 * 1024,
    });
    if (response.status !== 200) throw new ToolTransientError(`Gemini model list answered ${response.status}`);
    const payload = JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8')) as {
      models?: unknown;
      nextPageToken?: unknown;
    };
    for (const entry of Array.isArray(payload.models) ? payload.models : []) {
      if (entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') {
        entries.push(entry as GeminiModelEntry);
      }
    }
    pageToken = typeof payload.nextPageToken === 'string' && payload.nextPageToken ? payload.nextPageToken : undefined;
    if (!pageToken) break;
  }
  return entries;
}

/**
 * `models/gemini-2.5-flash` → the seed entry when there is one; otherwise an
 * `unknown`-tier definition, because the listing says nothing about price.
 * A `-tts` id speaks and does not chat; everything else is assumed to chat.
 */
export function toDefinition(entry: GeminiModelEntry): ModelDefinition {
  const id = entry.name.replace(/^models\//, '');
  const seeded = MODELS.find((model) => model.id === id);
  if (seeded) return seeded;
  const speaks = /-tts\b/.test(id);
  return {
    id,
    label: entry.displayName || id,
    tier: 'unknown',
    ...(typeof entry.inputTokenLimit === 'number' ? { contextTokens: entry.inputTokenLimit } : {}),
    capabilities: speaks ? TTS : { ...NO_CAPABILITIES, json: true, streaming: true },
  };
}

/** Whether this listing entry is a model the lab could call at all. */
export function isCallable(entry: GeminiModelEntry): boolean {
  const methods = entry.supportedGenerationMethods ?? [];
  return methods.includes('generateContent') || /-tts\b/.test(entry.name);
}
