import { autoSelectable, selectableModels, tierLabel, type ModelDefinition } from '@homelab/shared';
import { cloudflareProvider } from './cloudflare.js';
import { geminiProvider } from './gemini.js';
import { groqProvider } from './groq.js';
import type { AIProvider, ProviderCtx } from './provider.js';

export * from './provider.js';
export * from './openai-compatible.js';
export * from './affordable.js';
export { cloudflareProvider } from './cloudflare.js';
export { geminiProvider, GEMINI_BASE, geminiHeaders } from './gemini.js';
export { groqProvider } from './groq.js';
export * from './gemini-tts.js';

/**
 * The AI providers this lab can call — the registry, and the only one.
 *
 * An entry here plus a credential type is the whole of adding a provider: the
 * nodes do not change, and neither do the workflows built on them. There is no
 * second catalogue describing the same providers, for the same reason there is
 * no node registry (ADR 0008).
 *
 * Ordered by how a router should prefer them when nothing else distinguishes
 * two candidates: providers whose free tier is verifiable come first.
 */
export const AI_PROVIDERS: readonly AIProvider[] = [
  groqProvider,
  geminiProvider,
  cloudflareProvider,
];

export function aiProvider(id: string): AIProvider | undefined {
  return AI_PROVIDERS.find((provider) => provider.id === id);
}

export interface ModelOptionEntry {
  value: string;
  label: string;
  detail: string;
}

/**
 * Every model on offer, for a node's searchable dropdown.
 *
 * Deduplicated by id, first provider wins. Two providers can offer the same
 * model under the same id, and a dropdown with the same entry twice is a
 * dropdown an operator does not trust. A node that needs to know *which*
 * provider serves a model uses that provider's own option set instead of this
 * one.
 *
 * The tier travels in `detail`, so the cost of a model is visible at the moment
 * it is chosen rather than discovered on the bill.
 */
export function allModels(): ModelOptionEntry[] {
  const seen = new Set<string>();
  const options: ModelOptionEntry[] = [];

  for (const provider of AI_PROVIDERS) {
    for (const model of provider.models) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      options.push({
        value: model.id,
        label: model.label,
        detail: `${provider.label} · ${tierLabel(model.tier)}`,
      });
    }
  }
  return options;
}

/** The models one provider offers, as dropdown entries. */
export function modelOptions(models: readonly ModelDefinition[]): ModelOptionEntry[] {
  return models.map((model) => ({
    value: model.id,
    label: model.label,
    detail: [
      tierLabel(model.tier),
      model.mayTrainOnPrompts === true ? 'may train on your prompts' : null,
      model.contextTokens ? `${Math.round(model.contextTokens / 1000)}k context` : null,
    ]
      .filter((part): part is string => part !== null)
      .join(' · '),
  }));
}

export interface DiscoveredModels {
  models: ModelDefinition[];
  source: 'live' | 'seed';
  /** Why discovery fell back, when it did. Shown beside the dropdown. */
  error?: string;
}

/**
 * A provider's current models, live where it can and seeded where it cannot.
 *
 * **Failure is soft, deliberately.** This runs while someone waits on a
 * dropdown in the node inspector, and a provider having a bad minute must not
 * turn into a config panel that cannot be filled in. Falling back to the seed
 * leaves the operator with a usable — if slightly stale — list and a sentence
 * saying so, which is strictly better than an empty select and a spinner.
 */
export async function discoverModels(
  provider: AIProvider,
  context: ProviderCtx,
): Promise<DiscoveredModels> {
  if (!provider.listModels) return { models: [...provider.models], source: 'seed' };

  try {
    const models = await provider.listModels(context);
    if (models.length === 0) return { models: [...provider.models], source: 'seed' };
    return { models, source: 'live' };
  } catch (error) {
    return {
      models: [...provider.models],
      source: 'seed',
      error: error instanceof Error ? error.message : 'Model discovery failed',
    };
  }
}

export { autoSelectable, selectableModels, tierLabel };
