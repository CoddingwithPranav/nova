import { getPublicModelDefinitions } from '@cortexkit/antigravity-auth-core';
import { ReasoningValidationError } from './errors.js';

/**
 * How hard a model is asked to think, where the model offers a choice.
 *
 * The three efforts are OpenAI's words; the labels a person sees are Fast,
 * Balanced and Deep. `medium` is deliberately *not* a variant lookup — it
 * means "leave the provider's own default alone", which is why
 * `reasoningVariant` returns undefined for it and why a model with no `low`
 * or `high` variant still reports `medium` as available.
 */
export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface ReasoningVariant {
  disabled?: boolean;
  thinkingLevel?: string;
  thinkingBudget?: number;
}

interface AntigravityModelDefinition {
  reasoning?: boolean;
  variants?: Record<string, ReasoningVariant>;
}

function definitions(): Record<string, AntigravityModelDefinition> {
  return getPublicModelDefinitions() as Record<string, AntigravityModelDefinition>;
}

/** The efforts this model really advertises. Empty for a model that cannot think. */
export function reasoningEfforts(model: string): ReasoningEffort[] {
  const definition = definitions()[model];
  if (!definition?.reasoning) return [];
  const variants = definition.variants ?? {};
  return [
    ...(variants.low && !variants.low.disabled ? (['low'] as const) : []),
    'medium' as const,
    ...(variants.high && !variants.high.disabled ? (['high'] as const) : []),
  ];
}

/**
 * The thinking override for one effort, or undefined to leave the default.
 *
 * Throws rather than silently downgrading: an unsupported combination that
 * quietly ran at another effort would report success for a request nobody
 * made.
 */
export function reasoningVariant(
  model: string,
  effort: ReasoningEffort | undefined,
): ReasoningVariant | undefined {
  if (!effort || effort === 'medium') return undefined;
  if (!reasoningEfforts(model).includes(effort)) throw new ReasoningValidationError(model, effort);
  return definitions()[model]?.variants?.[effort];
}

/** What the effort is called in the interface. */
export const REASONING_LABELS: Record<ReasoningEffort, string> = {
  low: 'Fast',
  medium: 'Balanced',
  high: 'Deep',
};
