import type { ModelDefinition, ModelTier } from '@homelab/shared';
import type { HttpClient } from '@homelab/tool-sdk';

/**
 * The AI contract every provider satisfies.
 *
 * It began as one text completion with a system prompt, on the principle that a
 * broader interface invents requirements before there is a second provider to
 * check them against. There are now six, so the requirements are no longer
 * invented: structured output, vision and live model discovery are things
 * several of them really do, and the Free AI Router cannot route without
 * knowing which.
 *
 * What kept the widening honest is that **nothing is assumed**. A provider
 * declares what it can do in `capabilities`, and a model declares its own in
 * `capabilities` and `tier`. The router reads those rather than inferring from
 * a model id — inference is wrong often enough to matter, since several
 * OpenAI-compatible free models do not in fact support `response_format`.
 */

export interface CompletionRequest {
  model: string;
  /** Sets the behaviour. Kept separate because every provider treats it so. */
  system?: string | undefined;
  prompt: string;
  /** 0 is deterministic-ish; 1 is loose. Providers clamp to their own range. */
  temperature?: number | undefined;
  maxOutputTokens?: number | undefined;
  /**
   * Ask for JSON rather than prose. Only meaningful where the chosen model's
   * `capabilities.json` is true; a provider whose model cannot do it must say
   * so rather than sending the flag and hoping.
   */
  responseFormat?: 'text' | 'json' | undefined;
  /** A JSON Schema for the answer, where the provider supports schema-guided output. */
  jsonSchema?: Record<string, unknown> | undefined;
  /**
   * Images for a multimodal request, already resolved to something sendable.
   * A data URL keeps the bytes off the public internet, which matters because
   * the alternative — a URL — would require the lab to host the image.
   */
  images?: readonly ImageInput[] | undefined;
  stop?: readonly string[] | undefined;
}

export interface ImageInput {
  /** `data:image/png;base64,…` or an https URL the provider can fetch. */
  url: string;
  mimeType?: string | undefined;
}

export interface CompletionResponse {
  text: string;
  model: string;
  provider: string;
  /** Absent where the provider does not report usage. */
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
  /** Why generation stopped — `stop`, `length`, or the provider's own word. */
  finishReason?: string | undefined;
  /**
   * What the model that answered actually cost.
   *
   * Recorded on the response, not just consulted before the call, so a run's
   * history says what was spent rather than what was intended. They differ
   * whenever a provider silently substitutes a model.
   */
  tier: ModelTier;
  detail: Record<string, unknown>;
}

/** What the provider's API can do at all, before any model is chosen. */
export interface ProviderCapabilities {
  chat: boolean;
  reasoning: boolean;
  vision: boolean;
  /** A `response_format` or equivalent. */
  json: boolean;
  streaming: boolean;
}

/** Everything a provider is handed. It never sees the vault or a raw socket. */
export interface ProviderCtx {
  http: HttpClient;
  credentials: Record<string, string>;
  signal?: AbortSignal | undefined;
}

export interface AIProvider {
  /** Matches the credential type a node asks for. */
  readonly id: string;
  readonly label: string;
  readonly documentationUrl: string;
  readonly pricingUrl?: string;
  readonly capabilities: ProviderCapabilities;
  /**
   * The seed list: models worth offering before anyone has saved a key.
   *
   * Always present, even for a provider that can enumerate live. A dropdown
   * that stays empty until a credential exists is a worse first run than a
   * list occasionally a release behind, and — more importantly — a seed is
   * what the node falls back to when discovery fails, so a provider outage
   * degrades the picker instead of emptying it.
   *
   * Every entry carries a `verifiedAt`, because a seed's age is the only
   * honest thing to say about how far its prices can have drifted.
   */
  readonly models: readonly ModelDefinition[];

  /**
   * Whether the provider can be enumerated, and at what price of admission.
   *
   * Declared rather than inferred, so a caller can tell the difference between
   * "this list needs a key you have not chosen yet" and "this provider cannot
   * be listed at all" — which read identically from a failed request, and
   * which want opposite things said to the operator.
   *
   * - `none`   — no list endpoint. Cloudflare publishes its catalogue as a web
   *              page, so the seed is the whole truth.
   * - `open`   — enumerable unauthenticated, which is what lets a dropdown
   *              fill on a fresh install before any credential exists.
   * - `keyed`  — needs a credential. Groq and Cloudflare. Calling without one
   *              buys a guaranteed 401, so callers do not.
   */
  readonly discovery: 'none' | 'open' | 'keyed';

  /** Present exactly when `discovery` is not `none`. */
  listModels?(context: ProviderCtx): Promise<ModelDefinition[]>;

  complete(request: CompletionRequest, context: ProviderCtx): Promise<CompletionResponse>;
}

/**
 * A rough token count, for deciding whether input must be trimmed.
 *
 * Not a real tokeniser: shipping one would mean a large dependency per vendor,
 * all of which disagree anyway. Four characters per token is the widely used
 * approximation and is close enough for "will this fit", which is the only
 * question asked of it. It errs high, so trimming is conservative.
 */
export function approximateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Trims text to fit a token budget, cutting at a paragraph or sentence
 * boundary where one is close by.
 *
 * Cutting mid-sentence produces a summary that confidently describes a
 * truncated final thought, which is worse than a slightly shorter input.
 */
export function trimToTokens(text: string, maxTokens: number): { text: string; trimmed: boolean } {
  const maxChars = maxTokens * 4;
  if (text.length <= maxChars) return { text, trimmed: false };

  const cut = text.slice(0, maxChars);
  // Look back over the last 10% for somewhere clean to stop.
  const window = Math.floor(maxChars * 0.1);
  const boundary = Math.max(
    cut.lastIndexOf('\n\n', maxChars),
    cut.lastIndexOf('. ', maxChars),
    cut.lastIndexOf('\n', maxChars),
  );

  // `>=`, not `>`: a boundary landing exactly on the window edge is inside the
  // window, and rejecting it would discard a perfectly good cut point in favour
  // of slicing mid-sentence.
  return {
    text: boundary >= maxChars - window ? cut.slice(0, boundary + 1) : cut,
    trimmed: true,
  };
}
