import { ToolPermanentError } from '@homelab/tool-sdk';
import type { ModelDefinition, ModelTier } from '@homelab/shared';
import { discoverModels } from './index.js';
import type { AIProvider, ProviderCtx } from './provider.js';

/**
 * The execute-time money gate, shared by every node that names a model.
 *
 * It lived in the chat node until the TTS nodes needed it too, and a tool
 * cannot import another tool — so it sits with the providers, which is where
 * the tiers it reads come from.
 */

export type AffordabilityCtx = ProviderCtx & { signal: AbortSignal };

/**
 * Refuses a model the operator has not agreed to pay for.
 *
 * Enforced here, at execute time, and not only in the dropdown. The dropdown
 * is a courtesy; this is the guarantee. A graph can be imported, hand-edited,
 * or one day written by an agent, and none of those pass through a config
 * panel.
 *
 * Returns the tier so it can be recorded on the run.
 */
export async function assertAffordable(
  provider: AIProvider,
  modelId: string,
  allowPaid: boolean,
  context: AffordabilityCtx,
): Promise<ModelTier> {
  const tier = await tierOf(provider, modelId, context);

  if (tier === 'free') return tier;

  if (tier === 'paid' && !allowPaid) {
    throw new ToolPermanentError(
      `"${modelId}" is a paid ${provider.label} model and this node is set to free models only.`,
      undefined,
      {
        remediation:
          'Pick a model marked Free, or tick "Permit a model that is not free" on this node.',
      },
    );
  }

  if (tier === 'unknown') {
    // Not "probably free". Unverified is the state the whole tier system
    // exists to keep distinct, and guessing in this direction is the one that
    // produces a bill.
    throw new ToolPermanentError(
      `The price of "${modelId}" could not be verified with ${provider.label}, so it will not be used automatically.`,
      undefined,
      {
        remediation:
          'Pick a model marked Free. If you know this model is within your quota, that is a decision only you can make — check the provider dashboard first.',
      },
    );
  }

  return tier;
}

export async function tierOf(
  provider: AIProvider,
  modelId: string,
  context: AffordabilityCtx,
): Promise<ModelTier> {
  const seeded = provider.models.find((model: ModelDefinition) => model.id === modelId);
  if (seeded) return seeded.tier;

  // Not in the seed. For a rotating pool that is the normal case rather than
  // an error, so it is worth one lookup — but only for a provider that can
  // actually answer, and a failed lookup leaves the tier unverified rather
  // than optimistic.
  if (provider.discovery === 'none') return 'unknown';

  const discovered = await discoverModels(provider, context);
  return discovered.models.find((model) => model.id === modelId)?.tier ?? 'unknown';
}
