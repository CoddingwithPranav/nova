import { describe, expect, it } from 'vitest';
import { approximateTokens, trimToTokens } from './provider.js';
import { allModels, aiProvider, AI_PROVIDERS } from './index.js';

describe('approximateTokens', () => {
  it('estimates about four characters per token', () => {
    expect(approximateTokens('')).toBe(0);
    expect(approximateTokens('a'.repeat(400))).toBe(100);
  });

  it('rounds up, so an estimate is never optimistic', () => {
    // Erring high means trimming is conservative: a slightly shorter input
    // beats a request the provider rejects for being over context.
    expect(approximateTokens('abc')).toBe(1);
    expect(approximateTokens('a'.repeat(401))).toBe(101);
  });
});

describe('trimToTokens', () => {
  it('leaves text that already fits completely alone', () => {
    const text = 'short enough';
    expect(trimToTokens(text, 1000)).toEqual({ text, trimmed: false });
  });

  it('cuts text that does not fit and says so', () => {
    const result = trimToTokens('a'.repeat(10_000), 100);
    expect(result.trimmed).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(400);
  });

  it('prefers a paragraph or sentence boundary near the cut', () => {
    // Cutting mid-sentence produces a summary that confidently describes a
    // truncated final thought — worse than a slightly shorter input.
    const body = `${'x'.repeat(360)}. Final sentence that runs past the limit and keeps going.`;
    const result = trimToTokens(body, 100);
    expect(result.trimmed).toBe(true);
    expect(result.text.endsWith('.')).toBe(true);
  });

  it('cuts hard when there is no boundary to find', () => {
    // A single 10,000-character word has nowhere clean to stop, and returning
    // the whole thing would defeat the budget.
    const result = trimToTokens('x'.repeat(10_000), 100);
    expect(result.text).toHaveLength(400);
  });
});

describe('the provider registry', () => {
  it('resolves a registered provider and nothing else', () => {
    expect(aiProvider('groq')?.label).toBe('Groq');
    expect(aiProvider('nope')).toBeUndefined();
  });

  it('offers every provider a model list, so the dropdown is never empty', () => {
    for (const provider of AI_PROVIDERS) {
      expect(provider.models.length).toBeGreaterThan(0);
    }
  });

  it('flattens models across providers, labelled by who serves them', () => {
    const models = allModels();
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((model) => model.value && model.label && model.detail)).toBe(true);
    // Ids must be unique or the dropdown cannot resolve a selection.
    expect(new Set(models.map((m) => m.value)).size).toBe(models.length);
  });
});
