import { describe, expect, it, vi } from 'vitest';
import { fetchGeminiModels, geminiProvider, isCallable, tierOf, toDefinition } from './gemini.js';
import type { ProviderCtx } from './provider.js';

function ctx(pages: unknown[]): ProviderCtx {
  let call = 0;
  return {
    http: {
      request: vi.fn(async (url: string) => ({
        status: 200,
        statusText: 'OK',
        headers: {},
        url,
        redirects: [],
        durationMs: 1,
        body: Buffer.from(JSON.stringify(pages[call++] ?? {})),
      })),
    } as unknown as ProviderCtx['http'],
    credentials: { apiKey: 'AIza-test' },
  };
}

describe('Gemini', () => {
  it('reads the model id from `name` without its `models/` prefix, and keeps the seed for the ones it knows', () => {
    expect(toDefinition({ name: 'models/gemini-2.5-flash' }).tier).toBe('free');
    const unseeded = toDefinition({ name: 'models/gemini-9-flash-preview', displayName: 'Gemini 9', inputTokenLimit: 5 });
    expect(unseeded).toMatchObject({ id: 'gemini-9-flash-preview', label: 'Gemini 9', tier: 'unknown', contextTokens: 5 });
  });

  it('marks a `-tts` model as speech and not chat', () => {
    const tts = toDefinition({ name: 'models/gemini-9-flash-tts-preview' });
    expect(tts.capabilities).toMatchObject({ tts: true, chat: false });
    expect(toDefinition({ name: 'models/gemini-3.1-flash-tts-preview' }).capabilities.tts).toBe(true);
    expect(toDefinition({ name: 'models/gemini-2.5-flash' }).capabilities.tts).toBe(false);
  });

  it('refuses to guess the price of a model the pricing page has not been read for', () => {
    expect(tierOf('gemini-2.5-flash')).toBe('free');
    expect(tierOf('gemini-2.5-pro-preview-tts')).toBe('paid');
    expect(tierOf('gemini-9-ultra')).toBe('unknown');
  });

  it('pages through the listing with the key in the header', async () => {
    const context = ctx([
      { models: [{ name: 'models/a', supportedGenerationMethods: ['generateContent'] }], nextPageToken: 'p2' },
      { models: [{ name: 'models/embedding-1', supportedGenerationMethods: ['embedContent'] }] },
    ]);
    const entries = await fetchGeminiModels(context);
    expect(entries.map((entry) => entry.name)).toEqual(['models/a', 'models/embedding-1']);
    expect(entries.filter(isCallable).map((entry) => entry.name)).toEqual(['models/a']);
    const request = context.http.request as ReturnType<typeof vi.fn>;
    expect(request.mock.calls[0]![1].headers['x-goog-api-key']).toBe('AIza-test');
    expect(String(request.mock.calls[1]![0])).toContain('pageToken=p2');
  });

  it('lists what the key can use, seeded where known', async () => {
    const models = await geminiProvider.listModels!(ctx([{ models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-x' }] }]));
    expect(models.map((model) => [model.id, model.tier])).toEqual([
      ['gemini-2.5-flash', 'free'],
      ['gemini-x', 'unknown'],
    ]);
  });
});
