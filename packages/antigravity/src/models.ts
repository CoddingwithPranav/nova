import { getPublicModelDefinitions } from '@cortexkit/antigravity-auth-core';
import { REASONING_LABELS, reasoningEfforts, type ReasoningEffort } from './reasoning.js';

/**
 * What Antigravity publishes, as a list the lab can render.
 *
 * Wrapped here rather than read from `auth-core` at the call site, because
 * every place that reaches past this package for a provider detail is a place
 * that breaks silently when the library moves — which the standalone server's
 * own maintenance notes listed as the debt most worth paying off.
 *
 * **Model ids are not a stable contract.** They come from the client library's
 * registry and Antigravity changes them; nothing should hard-code one without
 * a fallback.
 */
export interface AntigravityModel {
  id: string;
  label: string;
  /** The efforts this model advertises. Empty for one that cannot think. */
  reasoningEfforts: ReasoningEffort[];
  /** How the efforts read in a dropdown. */
  reasoningLabel: string;
  /**
   * Whether this model can drive an agent turn.
   *
   * Tool calling plus a text-only answer. The registry marks every model
   * `tool_call: true`, image models included, so the discriminating field is
   * the *output* modality: `antigravity-gemini-3.1-flash-image` answers in
   * pictures and prose, and Nova started every conversation on it because it
   * was simply the first key in the registry. A model that draws instead of
   * calling a tool looks exactly like an agent that has stopped working.
   */
  agentic: boolean;
}

/**
 * What a node asks when it names no model — a catalogue id, never an alias.
 *
 * Nova, 2026-10-06: every text node defaulted to the bare `gemini-flash`, a
 * name the client library does not know and so sent to Google verbatim.
 * Google stopped serving it — `429 RESOURCE_EXHAUSTED` on every account, with
 * the Gemini quota reading 99% — while `antigravity-gemini-3.8-flash` answered
 * on the same accounts at once. Its ladder's `gemini-pro` was the same alias,
 * and the Claude/GPT group had spent its weekly limit, so all fifteen channel
 * Shorts, the audiobook and idea research failed through six auto-retries.
 */
export const DEFAULT_TEXT_MODEL = 'antigravity-gemini-3.8-flash';

/**
 * The only models the lab offers and asks — Gemini 3.8 Flash, alone
 * (operator, 2026-10-31: "they now only have one Gemini model … remove Claude
 * or any other model, they will remove it in future").
 *
 * Google retired Gemini 3.1 Pro, 3.6 Flash and 3.7 Flash from Antigravity on
 * 2026-10-12, and removes Claude Sonnet/Opus 4.6 and GPT-OSS 120B on
 * 2026-11-02, leaving 3.8 Flash the one model every account keeps. The
 * client library's registry still lists them (2.2.1, and 3.0.20 lists
 * Claude 5.5 and a "Gemini 4 Argon" besides), so the registry is no longer
 * what decides: a model reaches a dropdown, Nova or a node only by being here.
 */
export const SERVED_MODELS: readonly string[] = [DEFAULT_TEXT_MODEL];

/**
 * The model to ask for a stored name. A served id is itself; anything else —
 * an old alias (`gemini-flash`, `gemini-pro`), a retired Gemini, a Claude or GPT id in a saved graph or an
 * old conversation — is asked as the default, so nothing saved before the
 * models went away fails for naming one.
 */
export function canonicalModel(id: string): string {
  return SERVED_MODELS.includes(id) ? id : DEFAULT_TEXT_MODEL;
}

/**
 * A retired model answers `200` with an apology as its whole reply — "Gemini
 * 3.5 Flash is no longer available. Please switch to …" (nova, 2026-10-07) —
 * which a node would otherwise take as its answer.
 */
export function isRetiredModelReply(text: string): boolean {
  return /\bis no longer available\. Please switch to\b/i.test(text.slice(0, 400));
}

export function antigravityModels(): AntigravityModel[] {
  const definitions = getPublicModelDefinitions() as Record<
    string,
    { displayName?: string; tool_call?: boolean; modalities?: { output?: string[] } }
  >;

  return Object.keys(definitions)
    .filter((id) => SERVED_MODELS.includes(id))
    .map((id) => {
      const efforts = reasoningEfforts(id);
      const definition = definitions[id];
      const outputs = definition?.modalities?.output ?? ['text'];
      return {
        id,
        label: definition?.displayName?.trim() || id,
        agentic: definition?.tool_call !== false && !outputs.includes('image'),
        reasoningEfforts: efforts,
        reasoningLabel: efforts.length
          ? `Reasoning: ${efforts.map((effort) => REASONING_LABELS[effort]).join(' · ')}`
          : 'No reasoning choice',
      };
    });
}
