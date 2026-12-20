import { describe, expect, it } from 'vitest';
import {
  autoSelectable,
  NO_CAPABILITIES,
  selectableModels,
  tierLabel,
  type ModelDefinition,
  type ModelTier,
} from './model-tier.js';

function model(id: string, tier: ModelTier): ModelDefinition {
  return { id, label: id, tier, capabilities: NO_CAPABILITIES };
}

describe('autoSelectable', () => {
  it('admits only a model known to be free', () => {
    expect(autoSelectable(model('a', 'free'))).toBe(true);
    expect(autoSelectable(model('b', 'paid'))).toBe(false);
  });

  it('refuses an unverified model', () => {
    // The whole reason `unknown` exists. Treating "we could not read the price"
    // as "the price is zero" is how an automated router bills someone.
    expect(autoSelectable(model('c', 'unknown'))).toBe(false);
  });
});

describe('selectableModels', () => {
  const models = [model('free', 'free'), model('paid', 'paid'), model('mystery', 'unknown')];

  it('offers only free models by default', () => {
    expect(selectableModels(models).map((m) => m.id)).toEqual(['free']);
  });

  it('adds paid models once the operator opts in', () => {
    expect(selectableModels(models, { allowPaid: true }).map((m) => m.id)).toEqual([
      'free',
      'paid',
    ]);
  });

  it('still withholds unverified models under allowPaid', () => {
    // `allowPaid` is consent to a known cost, not to an unbounded one.
    expect(selectableModels(models, { allowPaid: true }).map((m) => m.id)).not.toContain('mystery');
  });
});

describe('tierLabel', () => {
  it('tells an operator what to do about an unverified model, not just its name', () => {
    expect(tierLabel('unknown')).toMatch(/not auto-selected/i);
    expect(tierLabel('paid')).toMatch(/billed/i);
    expect(tierLabel('free')).toBe('Free');
  });
});
