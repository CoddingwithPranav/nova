import { type ModelDefinition, NO_CAPABILITIES } from '@homelab/shared';
import { ToolTransientError } from '@homelab/tool-sdk';
import { openAiCompatibleComplete, type OpenAiCompatibleConfig } from './openai-compatible.js';
import type { AIProvider, CompletionRequest, CompletionResponse, ProviderCtx } from './provider.js';

/**
 * Cloudflare Workers AI.
 *
 * OpenAI-compatible at `/ai/v1/chat/completions`, under the account id — which
 * is why its credential carries an account id beside the token, and why the
 * endpoint is built per request rather than being a module constant.
 *
 * **The tier is per model, not account-wide.** This adapter used to report
 * every Cloudflare model as `free` on the theory that the neuron allowance is
 * shared and the model itself never costs anything. That is wrong: Cloudflare
 * publishes a short list of models that require the Workers Paid plan or
 * prepaid AI Gateway credit, and on the Free plan a request for one of them
 * fails rather than falling back. Reporting them as free meant the router
 * would auto-select a model this account cannot call.
 *
 * The 10 000 neurons/day allowance is real and separate: it applies to every
 * model on both plans, resets at 00:00 UTC, and on the Free plan there is no
 * overage — requests fail rather than bill. So this is still the one provider
 * where exhausting the free tier costs nothing and breaks everything.
 */

const VERIFIED_AT = '2026-08-28';
const TEXT = { ...NO_CAPABILITIES, json: true, streaming: true };
const REASONING = { ...TEXT, reasoning: true };

/**
 * The models Cloudflare's pricing page lists as needing Workers Paid or
 * prepaid AI Gateway credit, verified on {@link VERIFIED_AT}.
 *
 * A list rather than a rule, because there is no field in the catalogue
 * response that says so — the pricing page is the only source. It is dated for
 * exactly that reason: when it goes stale the failure is a paid model offered
 * as free, so it needs re-checking rather than trusting.
 *
 * Note `glm-5.3-flash`: the "-flash" suffix reads as the cheap variant and is
 * not. Inferring the tier from the name would get this one wrong.
 */
const PAID_MODEL_IDS: ReadonlySet<string> = new Set([
  '@cf/moonshotai/kimi-k2.6',
  '@cf/moonshotai/kimi-k2.7-code',
  '@cf/zai-org/glm-5.2',
  '@cf/zai-org/glm-5.3-flash',
  '@cf/deepseek-ai/deepseek-v4-flash-0731',
  '@cf/deepseek-ai/deepseek-v4-pro-0813',
]);

/**
 * The fallback list, used only when the catalogue call fails.
 *
 * Shorter than the real catalogue on purpose — it is a safety net for a
 * dropdown that must not block a save, not a second source of truth.
 */
const SEED: ReadonlyArray<Omit<ModelDefinition, 'verifiedAt'>> = [
  {
    id: '@cf/zai-org/glm-4.7-flash',
    label: 'GLM 4.7 Flash',
    tier: 'free',
    contextTokens: 128_000,
    capabilities: TEXT,
  },
  {
    id: '@cf/google/gemma-4-26b-a4b-it',
    label: 'Gemma 4 26B',
    tier: 'free',
    contextTokens: 128_000,
    capabilities: TEXT,
  },
  {
    id: '@cf/openai/gpt-oss-20b',
    label: 'GPT-OSS 20B',
    tier: 'free',
    contextTokens: 128_000,
    capabilities: REASONING,
  },
  {
    id: '@cf/openai/gpt-oss-120b',
    label: 'GPT-OSS 120B',
    tier: 'free',
    contextTokens: 128_000,
    capabilities: REASONING,
  },
  {
    id: '@cf/nvidia/nemotron-3-120b-a12b',
    label: 'Nemotron 3 120B',
    tier: 'free',
    contextTokens: 128_000,
    capabilities: REASONING,
  },
  // Listed so the dropdown can say *why* they are refused, rather than
  // omitting them and leaving "where is Kimi" unanswerable.
  { id: '@cf/moonshotai/kimi-k2.6', label: 'Kimi K2.6', tier: 'paid', capabilities: TEXT },
  {
    id: '@cf/moonshotai/kimi-k2.7-code',
    label: 'Kimi K2.7 Code',
    tier: 'paid',
    capabilities: TEXT,
  },
  { id: '@cf/zai-org/glm-5.2', label: 'GLM 5.2', tier: 'paid', capabilities: REASONING },
  {
    id: '@cf/zai-org/glm-5.3-flash',
    label: 'GLM 5.3 Flash',
    tier: 'paid',
    capabilities: REASONING,
  },
  {
    id: '@cf/deepseek-ai/deepseek-v4-flash-0731',
    label: 'DeepSeek V4 Flash',
    tier: 'paid',
    capabilities: REASONING,
  },
  {
    id: '@cf/deepseek-ai/deepseek-v4-pro-0813',
    label: 'DeepSeek V4 Pro',
    tier: 'paid',
    capabilities: REASONING,
  },
];

const MODELS: readonly ModelDefinition[] = SEED.map((model) => ({
  ...model,
  verifiedAt: VERIFIED_AT,
}));

const API_BASE = 'https://api.cloudflare.com/client/v4';

/** The tier of any Cloudflare model id, live or hand-typed. */
export function cloudflareTierOf(modelId: string): 'free' | 'paid' {
  return PAID_MODEL_IDS.has(modelId) ? 'paid' : 'free';
}

function configFor(credentials: Record<string, string>): OpenAiCompatibleConfig {
  const accountId = credentials['accountId'] ?? '';
  return {
    providerId: 'cloudflare',
    label: 'Cloudflare Workers AI',
    endpoint: `${API_BASE}/accounts/${encodeURIComponent(accountId)}/ai/v1/chat/completions`,
    headers: (creds) => ({ authorization: `Bearer ${creds['apiToken'] ?? ''}` }),
    errorMessageOf: cloudflareErrorMessage,
    describeError: cloudflareDescribeError,
  };
}

/**
 * Cloudflare does not use OpenAI's `{ error: { message } }` envelope.
 *
 * Its own is `{ success: false, errors: [{ code, message }] }`, and reading
 * only the OpenAI shape meant every Cloudflare failure surfaced as a bare
 * status code with the actual reason discarded — "answered 400" where the body
 * said "Model not found". Both shapes are read, because the OpenAI-compatible
 * endpoint does sometimes answer in the OpenAI form.
 */
export function cloudflareErrorMessage(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;

  const errors = (payload as { errors?: unknown }).errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const messages = errors
      .map((entry) =>
        entry !== null && typeof entry === 'object'
          ? (entry as { message?: unknown }).message
          : undefined,
      )
      .filter((message): message is string => typeof message === 'string' && message.trim() !== '');
    if (messages.length > 0) return messages.join('; ');
  }

  const error = (payload as { error?: unknown }).error;
  if (typeof error === 'string' && error.trim()) return error;
  if (error !== null && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return undefined;
}

/**
 * Turns Cloudflare's failure into something an operator can act on.
 *
 * Each of these had the same generic remediation before ("check the prompt and
 * settings"), which is useless advice for five of the six. The distinction
 * that matters most is the paid-plan refusal: it looks like an ordinary 4xx
 * and the only fix is a plan change or a different model.
 */
export function cloudflareDescribeError(
  status: number,
  message: string | undefined,
): { message?: string; remediation?: string; transient?: boolean } | undefined {
  const text = (message ?? '').toLowerCase();

  if (/paid plan|workers paid|requires.*plan|not available on.*free/.test(text)) {
    return {
      remediation:
        'This model needs the Workers Paid plan or prepaid AI Gateway credit. Pick a free-plan model on this node, or upgrade the Cloudflare account.',
    };
  }

  if (/no such model|model not found|invalid model|unknown model/.test(text)) {
    return {
      remediation:
        'That model id is not in this account’s catalogue. Reopen the model list to refresh it — Cloudflare retires ids without notice.',
    };
  }

  if (/capacity|overloaded|no healthy|unavailable/.test(text)) {
    return {
      transient: true,
      remediation: 'Cloudflare is out of capacity for this model. It usually clears in a minute.',
    };
  }

  if (/neuron|daily limit|quota/.test(text)) {
    return {
      transient: true,
      remediation:
        'The account’s 10,000 daily neurons are spent. The allowance resets at 00:00 UTC; on the Workers Free plan requests fail rather than bill.',
    };
  }

  if (status === 401 || status === 403) {
    return {
      remediation:
        'Check the Cloudflare credential in Settings → Integrations. The token needs the Workers AI read and run permissions, and the account id must match it.',
    };
  }

  return undefined;
}

/**
 * The account's live catalogue.
 *
 * `docs/tools/ai.md` used to say Cloudflare publishes no list endpoint. It
 * does — `GET /accounts/{id}/ai/models/search` — which is why this provider
 * moved from `discovery: 'none'` to `'keyed'`. A hard-coded list was the one
 * place here where a retired id could not be corrected by anything.
 */
async function listCloudflareModels(context: ProviderCtx): Promise<ModelDefinition[]> {
  const accountId = context.credentials['accountId'] ?? '';
  const token = context.credentials['apiToken'] ?? '';
  if (!accountId || !token) throw new ToolTransientError('Cloudflare needs an account id and token');

  const url = new URL(`${API_BASE}/accounts/${encodeURIComponent(accountId)}/ai/models/search`);
  url.searchParams.set('task', 'Text Generation');
  // Experimental models come and go within weeks; a deprecated one is excluded
  // from the listing entirely, which is a better answer than a flag.
  url.searchParams.set('hide_experimental', 'true');
  url.searchParams.set('per_page', '100');

  const response = await context.http.request(url.toString(), {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
    ...(context.signal ? { signal: context.signal } : {}),
    // Short: someone is waiting on a dropdown that already has a seed list.
    timeoutMs: 15_000,
    maxResponseBytes: 8 * 1024 * 1024,
  });

  if (response.status !== 200) {
    throw new ToolTransientError(`Cloudflare's model list answered ${response.status}`);
  }

  const payload = JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8')) as unknown;
  const result =
    payload !== null && typeof payload === 'object'
      ? (payload as { result?: unknown }).result
      : null;
  if (!Array.isArray(result)) return [];

  return result
    .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
    .map(toModel)
    .filter((model): model is ModelDefinition => model !== null);
}

function toModel(entry: Record<string, unknown>): ModelDefinition | null {
  // Cloudflare's `name` is the `@cf/...` id used on the wire; `id` is a UUID.
  const id = typeof entry['name'] === 'string' ? entry['name'] : null;
  if (!id) return null;

  const properties = Array.isArray(entry['properties']) ? entry['properties'] : [];
  const property = (key: string): string | undefined => {
    for (const raw of properties) {
      if (raw === null || typeof raw !== 'object') continue;
      const record = raw as { property_id?: unknown; value?: unknown };
      if (record.property_id === key) {
        return typeof record.value === 'string' ? record.value : String(record.value ?? '');
      }
    }
    return undefined;
  };

  const context = Number(property('context_window') ?? property('max_input_tokens') ?? NaN);
  const deprecated = /true/i.test(property('deprecated') ?? '');

  return {
    id,
    label: id.split('/').at(-1) ?? id,
    tier: cloudflareTierOf(id),
    ...(Number.isFinite(context) && context > 0 ? { contextTokens: context } : {}),
    // Read, not inferred. Cloudflare's catalogue does not state per-model
    // structured-output support, and the OpenAI-compatible endpoint accepts
    // `response_format` for the text-generation task generally.
    capabilities: TEXT,
    ...(deprecated ? { deprecated: true } : {}),
    verifiedAt: VERIFIED_AT,
  };
}

export const cloudflareProvider: AIProvider = {
  id: 'cloudflare',
  label: 'Cloudflare Workers AI',
  documentationUrl: 'https://developers.cloudflare.com/workers-ai/get-started/rest-api/',
  pricingUrl: 'https://developers.cloudflare.com/workers-ai/platform/pricing/',
  capabilities: { chat: true, reasoning: true, vision: false, json: true, streaming: true },
  discovery: 'keyed',
  models: MODELS,

  async complete(request: CompletionRequest, context: ProviderCtx): Promise<CompletionResponse> {
    return openAiCompatibleComplete(
      configFor(context.credentials),
      request,
      context,
      cloudflareTierOf(request.model),
    );
  },

  async listModels(context: ProviderCtx): Promise<ModelDefinition[]> {
    return listCloudflareModels(context);
  },
};
