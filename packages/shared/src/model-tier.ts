import { z } from 'zod';

/**
 * What a model costs, and the one rule that follows from it.
 *
 * The platform routes automatically between AI providers (the Free AI Router
 * node), and the whole point of that node is that it must never quietly spend
 * a user's money. So the cost question is answered once, here, in a form every
 * provider adapter normalises to — because the providers themselves agree on
 * nothing:
 *
 * | Provider   | How it says a model is free                                   |
 * |------------|---------------------------------------------------------------|
 * | Groq       | nothing per-model; the free tier is account-wide               |
 * | Gemini     | nothing — Google stopped publishing per-model free limits      |
 * | Cloudflare | a published list of models needing the Workers Paid plan       |
 *
 * Normalising at the adapter boundary is what keeps the router's own logic to
 * a single predicate rather than six special cases.
 */

export const MODEL_TIERS = ['free', 'paid', 'unknown'] as const;
export const modelTierSchema = z.enum(MODEL_TIERS);
export type ModelTier = z.infer<typeof modelTierSchema>;

/**
 * What a model can actually do.
 *
 * Read rather than guessed. Inferring vision from an `-v` in the model id, or
 * JSON mode from the provider being OpenAI-compatible, is wrong often enough
 * to matter: plenty of models are OpenAI-compatible and still lack
 * `response_format`, and a caller that assumed otherwise would fail the node
 * instead of picking a model that works.
 */
export const modelCapabilitiesSchema = z.object({
  chat: z.boolean().default(true),
  reasoning: z.boolean().default(false),
  vision: z.boolean().default(false),
  /** Structured output — a `response_format` or an equivalent. */
  json: z.boolean().default(false),
  streaming: z.boolean().default(false),
  audioInput: z.boolean().default(false),
  embeddings: z.boolean().default(false),
  /** Speech out — a text-to-speech model, which is not a chat model. */
  tts: z.boolean().default(false),
});
export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export const NO_CAPABILITIES: ModelCapabilities = {
  chat: true,
  reasoning: false,
  vision: false,
  json: false,
  streaming: false,
  audioInput: false,
  embeddings: false,
  tts: false,
};

export const modelDefinitionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  tier: modelTierSchema,
  /** Roughly how much input it accepts, for a node's own truncation. */
  contextTokens: z.number().int().positive().optional(),
  capabilities: modelCapabilitiesSchema,
  /**
   * When this tier was last confirmed against the provider's own listing.
   *
   * A seed list ages. Recording when it was checked is what lets the dashboard
   * say "verified 6 months ago" rather than presenting a stale `free` with the
   * same confidence as one read from a live endpoint a second ago.
   */
  verifiedAt: z.iso.date().optional(),
  /**
   * Where a catalogue publishes it, it belongs beside the price rather than
   * buried in a log: "free" and "free because your prompts train the model"
   * are different offers, and an operator should see which one they took.
   */
  mayTrainOnPrompts: z.boolean().optional(),
  /**
   * Still callable, but on its way out.
   *
   * A deprecated model is never chosen automatically and is never a default,
   * because a workflow wired to one breaks on a date nobody here controls. It
   * stays selectable by hand: a graph that names it should keep working until
   * the provider actually removes it, and the operator is the one who decides
   * when to move.
   */
  deprecated: z.boolean().optional(),
});
export type ModelDefinition = z.infer<typeof modelDefinitionSchema>;

/**
 * **The rule.** Only a model known to be free may be chosen for the operator.
 *
 * `unknown` is deliberately not selectable. A model whose price cannot be read
 * from the provider's own listing is not "probably free" — it is unverified,
 * and treating unverified as free is exactly how an automated router bills
 * someone. Choosing a `paid` or `unknown` model stays possible; it just has to
 * be a person doing it, by name, with `allowPaid` set.
 */
export function autoSelectable(model: ModelDefinition): boolean {
  return model.tier === 'free' && model.deprecated !== true;
}

/** The models a router may pick from, given whether the node opted into paying. */
export function selectableModels(
  models: readonly ModelDefinition[],
  options: { allowPaid?: boolean } = {},
): ModelDefinition[] {
  if (!options.allowPaid) return models.filter(autoSelectable);
  // Even with `allowPaid`, `unknown` stays out of automatic selection: the
  // operator opted into a known cost, not into an unbounded one. A deprecated
  // model is excluded on the same principle — consenting to a cost is not
  // consenting to a model that will stop existing.
  return models.filter((model) => model.tier !== 'unknown' && model.deprecated !== true);
}

/**
 * How a tier reads in a dropdown.
 *
 * `unknown` says what to do about it, not just what it is — a label an
 * operator cannot act on is one they will ask about instead of resolving.
 */
export function tierLabel(tier: ModelTier): string {
  switch (tier) {
    case 'free':
      return 'Free';
    case 'paid':
      return 'Paid — billed to your account';
    case 'unknown':
      return 'Price unverified — not auto-selected';
  }
}
