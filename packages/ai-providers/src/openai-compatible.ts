import { rateLimitWait, type ModelTier } from '@homelab/shared';
import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import type { CompletionRequest, CompletionResponse, ProviderCtx } from './provider.js';

/**
 * One wire implementation, every provider.
 *
 * Groq and Cloudflare both expose an OpenAI-shaped `/chat/completions`, and so
 * does any provider likely to be added next. Writing that once rather than per
 * provider means one place to fix a header, one error classification, and no
 * chance for one of them to forget `ctx.signal`. What genuinely differs
 * between them is a base URL, a header, and which of their errors are worth
 * retrying — so that is all a provider supplies.
 *
 * **`ctx.http`, never `fetch` and never a vendor SDK.** The `openai` package
 * would work at the wire level and would opt every one of these providers out
 * of the connect-time SSRF guard, the response size cap, the redirect limit and
 * cancellation — all four of which exist precisely because a node's URL can
 * come from a webhook payload. See docs/http-safety.md.
 */

export interface OpenAiCompatibleConfig {
  providerId: string;
  label: string;
  /** The full chat-completions URL, base included. */
  endpoint: string;
  /** Most providers are `Bearer`; Pexels-style raw headers exist elsewhere. */
  headers(credentials: Record<string, string>): Record<string, string>;
  /** Wall-clock budget for one call. Sits inside the tool's own timeout. */
  timeoutMs?: number;
  /** Anything the provider requires on every request body. */
  extraBody?: Record<string, unknown>;
  /**
   * Where the provider names the failure in its body. Every one of these uses
   * `error.message`, but a provider that does not can say so rather than
   * having its real error swallowed into a bare status code.
   */
  errorMessageOf?(payload: unknown): string | undefined;
  /**
   * A provider's own reading of its failure.
   *
   * The status-based classification below is the right default and is wrong
   * for the cases a provider names in prose: Cloudflare's "requires the Workers
   * Paid plan" and "out of capacity" both arrive as ordinary 4xx/5xx and need
   * different advice and, for capacity, a different retryability. Returning
   * `undefined` keeps the default.
   */
  describeError?(
    status: number,
    message: string | undefined,
  ): { message?: string; remediation?: string; transient?: boolean } | undefined;
}

const DEFAULT_TIMEOUT_MS = 120_000;
/** Generous for prose, and small enough that a runaway response cannot fill the heap. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

interface ChatPayload {
  choices?: Array<{ message?: { content?: unknown }; finish_reason?: string }>;
  model?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  error?: { message?: string; type?: string; code?: string | number };
}

type MessageContent = string | Array<Record<string, unknown>>;

/**
 * Builds the `messages` array, folding images into the multimodal content form.
 *
 * A text-only request keeps `content` as a plain string rather than a
 * one-element array. Several providers accept only the string form for text,
 * and the array form is strictly more to go wrong, so it is used only when
 * there is actually an image to carry.
 */
export function buildMessages(
  request: CompletionRequest,
): Array<{ role: string; content: MessageContent }> {
  const messages: Array<{ role: string; content: MessageContent }> = [];
  if (request.system) messages.push({ role: 'system', content: request.system });

  const images = request.images ?? [];
  if (images.length === 0) {
    messages.push({ role: 'user', content: request.prompt });
    return messages;
  }

  messages.push({
    role: 'user',
    content: [
      { type: 'text', text: request.prompt },
      ...images.map((image) => ({ type: 'image_url', image_url: { url: image.url } })),
    ],
  });
  return messages;
}

/** The request body, with every optional field omitted rather than sent as null. */
export function buildChatBody(
  request: CompletionRequest,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    model: request.model,
    messages: buildMessages(request),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.maxOutputTokens === undefined
      ? {}
      : { max_completion_tokens: request.maxOutputTokens }),
    ...(request.stop && request.stop.length > 0 ? { stop: [...request.stop] } : {}),
    ...(request.responseFormat === 'json'
      ? {
          response_format: request.jsonSchema
            ? {
                type: 'json_schema',
                json_schema: { name: 'output', strict: true, schema: request.jsonSchema },
              }
            : { type: 'json_object' },
        }
      : {}),
    ...extra,
  };
}

export async function openAiCompatibleComplete(
  config: OpenAiCompatibleConfig,
  request: CompletionRequest,
  context: ProviderCtx,
  tier: ModelTier,
): Promise<CompletionResponse> {
  const { http, credentials, signal } = context;

  const response = await http.request(config.endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...config.headers(credentials) },
    body: JSON.stringify(buildChatBody(request, config.extraBody ?? {})),
    ...(signal ? { signal } : {}),
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: MAX_RESPONSE_BYTES,
  });

  const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
  let payload: ChatPayload = {};
  try {
    payload = JSON.parse(raw) as ChatPayload;
  } catch {
    // Parsed before the status is judged: several providers put the only
    // useful description of a 400 in a body that a status check alone throws
    // away, and a non-JSON 200 is itself a fault worth naming precisely.
    if (response.status === 200) {
      throw new ToolTransientError(`${config.label} returned a body that was not JSON`);
    }
  }

  assertOk(config, response.status, response.headers, payload);

  const choice = payload.choices?.[0];
  const text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
  if (!text.trim()) {
    // An empty completion usually means a content filter fired or the token
    // budget was spent on reasoning. Either way the node has no output, and
    // the same request often succeeds on a retry.
    throw new ToolTransientError(`${config.label} returned an empty completion`);
  }

  return {
    text,
    model: payload.model ?? request.model,
    provider: config.providerId,
    ...(payload.usage
      ? {
          usage: {
            ...(payload.usage.prompt_tokens === undefined
              ? {}
              : { inputTokens: payload.usage.prompt_tokens }),
            ...(payload.usage.completion_tokens === undefined
              ? {}
              : { outputTokens: payload.usage.completion_tokens }),
            ...(payload.usage.total_tokens === undefined
              ? {}
              : { totalTokens: payload.usage.total_tokens }),
          },
        }
      : {}),
    finishReason: choice?.finish_reason,
    tier,
    detail: { durationMs: response.durationMs, endpoint: config.providerId },
  };
}

/**
 * Turns a status into the right kind of error, or returns for a 200.
 *
 * Classification is worth the care: an unclassified permanent failure burns
 * three attempts and three resource reservations before handing the operator
 * the same message it had the first time (docs/tool-contract.md).
 */
export function assertOk(
  config: OpenAiCompatibleConfig,
  status: number,
  headers: Record<string, string>,
  payload: unknown,
): void {
  if (status === 200) return;

  const stated = (config.errorMessageOf ?? defaultErrorMessage)(payload);

  // The provider's own reading wins where it has one, because it is the only
  // thing that can tell "this model needs a paid plan" apart from any other
  // 4xx — and those need opposite advice.
  const described = config.describeError?.(status, stated);
  if (described) {
    const message = described.message ?? stated ?? `${config.label} answered ${status}`;
    const options = described.remediation ? { remediation: described.remediation } : {};
    throw described.transient
      ? new ToolTransientError(message, undefined, options)
      : new ToolPermanentError(message, undefined, options);
  }

  if (status === 401 || status === 403) {
    throw new ToolPermanentError(stated ?? `${config.label} rejected the API key`, undefined, {
      remediation: `Check the ${config.label} credential in Settings → Integrations and test it.`,
    });
  }

  if (status === 402) {
    // "This key has no credit." A retry cannot fix it, so it is permanent and
    // the remediation names the two things that actually would.
    throw new ToolPermanentError(
      stated ?? `${config.label} reports no remaining credit`,
      undefined,
      {
        remediation: `Top up the account, or select a free model on this node.`,
      },
    );
  }

  if (status === 429) {
    // Half these providers send no rate-limit headers at all, so the wait is a
    // hint for the operator rather than something waited out here — sleeping
    // would hold a resource reservation in order to do nothing.
    const wait = rateLimitWait({ attempt: 1, headers });
    throw new ToolTransientError(
      `${config.label} is rate limiting this key — retry in about ${Math.ceil(wait.waitMs / 1000)}s`,
      undefined,
      { remediation: 'Reduce how often this workflow runs, or add a second provider as fallback.' },
    );
  }

  if (status >= 500) {
    throw new ToolTransientError(stated ?? `${config.label} answered ${status}`);
  }

  // A 4xx that is not auth or rate limiting is the request's fault, and the
  // provider's own message beats the status every time: "model not found"
  // tells an operator what to change; a bare 400 does not.
  const message = stated ?? `${config.label} answered ${status}`;
  throw new ToolPermanentError(message, undefined, {
    remediation: /model/i.test(message)
      ? 'Pick a different model on this node — the one selected may have been retired.'
      : 'Check the prompt and settings on this node.',
  });
}

function defaultErrorMessage(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const error = (payload as { error?: unknown }).error;
  if (typeof error === 'string') return error;
  if (error !== null && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return undefined;
}

/**
 * Fetches an OpenAI-shaped `{ data: [...] }` model listing.
 *
 * Returns the raw entries; turning them into `ModelDefinition`s is each
 * provider's job, because that is exactly the part they do not agree on: some
 * publish a boolean for "free", some publish price strings, and some publish
 * nothing about cost at all — which is why `unknown` is a tier.
 */
export async function fetchModelList(
  url: string,
  context: ProviderCtx,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>[]> {
  const response = await context.http.request(url, {
    method: 'GET',
    headers,
    ...(context.signal ? { signal: context.signal } : {}),
    // Short: this runs while someone waits on a dropdown, and a slow answer is
    // worse than the seed list they already have.
    timeoutMs: 15_000,
    maxResponseBytes: 8 * 1024 * 1024,
  });

  if (response.status !== 200) {
    throw new ToolTransientError(`Model list answered ${response.status}`);
  }

  const payload = JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8')) as unknown;
  const data =
    payload !== null && typeof payload === 'object' ? (payload as { data?: unknown }).data : null;
  if (!Array.isArray(data)) return [];
  return data.filter((entry): entry is Record<string, unknown> => {
    return entry !== null && typeof entry === 'object';
  });
}
