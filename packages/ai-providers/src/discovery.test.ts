import { describe, expect, it, vi } from 'vitest';
import type { HttpResponse } from '@homelab/tool-sdk';
import { AI_PROVIDERS, aiProvider, allModels, discoverModels, modelOptions } from './index.js';
import { groqProvider } from './groq.js';
import type { AIProvider } from './provider.js';

function http(payload: unknown, over: Partial<HttpResponse> = {}) {
  const request = vi.fn(async (url: string) => ({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
    url,
    redirects: [],
    durationMs: 12,
    body: Buffer.from(JSON.stringify(payload)),
    ...over,
  }));
  return { request };
}

describe('the registry', () => {
  it('registers every provider exactly once', () => {
    const ids = AI_PROVIDERS.map((provider) => provider.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(['groq', 'gemini', 'cloudflare']));
  });

  it('gives every provider a seed list, so a dropdown works before a key is saved', () => {
    for (const provider of AI_PROVIDERS) {
      expect(provider.models.length).toBeGreaterThan(0);
      expect(aiProvider(provider.id)).toBe(provider);
    }
  });

  it('dates every seeded model, because a seed price ages', () => {
    for (const provider of AI_PROVIDERS) {
      for (const model of provider.models) {
        expect(model.verifiedAt, `${provider.id}/${model.id}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
  });

  it('never seeds a model as free without having checked it', () => {
    // The rule the whole tier system exists for. A `free` with no verification
    // date is an assertion nobody made.
    for (const provider of AI_PROVIDERS) {
      for (const model of provider.models.filter((m) => m.tier === 'free')) {
        expect(model.verifiedAt, `${provider.id}/${model.id}`).toBeDefined();
      }
    }
  });
});

describe('allModels', () => {
  it('offers each model id once, however many providers resell it', () => {
    const models = allModels();
    expect(new Set(models.map((m) => m.value)).size).toBe(models.length);
  });

  it('shows what a model costs at the moment it is chosen', () => {
    const models = allModels();
    expect(models.every((model) => model.detail.length > 0)).toBe(true);
    expect(models.some((model) => /Free/.test(model.detail))).toBe(true);
  });

  it('says plainly that an unverified model is not auto-selected', () => {
    const options = modelOptions([
      {
        id: 'x',
        label: 'X',
        tier: 'unknown',
        capabilities: aiProvider('groq')!.models[0]!.capabilities,
      },
    ]);
    expect(options[0]?.detail).toMatch(/not auto-selected/i);
  });
});

describe('discoverModels', () => {
  const provider = (over: Partial<AIProvider>): AIProvider =>
    ({ ...groqProvider, ...over }) as AIProvider;

  it('prefers the live list', async () => {
    const result = await discoverModels(
      provider({
        listModels: async () => [
          {
            id: 'live',
            label: 'Live',
            tier: 'free',
            capabilities: groqProvider.models[0]!.capabilities,
          },
        ],
      }),
      { http: http({}), credentials: {} },
    );
    expect(result).toMatchObject({ source: 'live' });
    expect(result.models.map((m) => m.id)).toEqual(['live']);
  });

  it('falls back to the seed when discovery throws, and says why', async () => {
    // A provider having a bad minute must not leave a config panel that cannot
    // be filled in; the operator gets a slightly stale list and a sentence.
    const result = await discoverModels(
      provider({
        listModels: async () => {
          throw new Error('upstream 503');
        },
      }),
      { http: http({}), credentials: {} },
    );
    expect(result.source).toBe('seed');
    expect(result.error).toBe('upstream 503');
    expect(result.models.length).toBeGreaterThan(0);
  });

  it('falls back to the seed rather than serving an empty dropdown', async () => {
    const result = await discoverModels(provider({ listModels: async () => [] }), {
      http: http({}),
      credentials: {},
    });
    expect(result.source).toBe('seed');
    expect(result.models.length).toBeGreaterThan(0);
  });

  it('falls back to the seed when Cloudflare has no credential to enumerate with', async () => {
    // Cloudflare does publish a catalogue endpoint — the docs used to claim it
    // did not — but it needs the account id and token, so an unconfigured node
    // still gets a usable dropdown rather than an empty one.
    const cloudflare = aiProvider('cloudflare')!;
    expect(cloudflare.discovery).toBe('keyed');
    const result = await discoverModels(cloudflare, { http: http({}), credentials: {} });
    expect(result.source).toBe('seed');
    expect(result.models.length).toBeGreaterThan(0);
  });
});

describe('the Cloudflare catalogue', () => {
  const credentials = { accountId: 'acct-1', apiToken: 'tok-1' };

  it('reads the model id from `name`, because `id` is a UUID', async () => {
    const cloudflare = aiProvider('cloudflare')!;
    const client = http({
      success: true,
      result: [
        {
          id: '2b3f4c1e-0000-0000-0000-000000000000',
          name: '@cf/openai/gpt-oss-20b',
          properties: [{ property_id: 'context_window', value: '128000' }],
        },
      ],
    });

    const result = await discoverModels(cloudflare, { http: client, credentials });

    expect(result.source).toBe('live');
    expect(result.models[0]).toMatchObject({
      id: '@cf/openai/gpt-oss-20b',
      tier: 'free',
      contextTokens: 128_000,
    });
  });

  it('marks the published paid-plan models paid, suffix notwithstanding', async () => {
    // The regression this guards: reporting every Cloudflare model as free on
    // the theory that the neuron allowance is account-wide. On Workers Free a
    // request for one of these fails outright, so the router must not pick one.
    const cloudflare = aiProvider('cloudflare')!;
    const client = http({
      success: true,
      result: [
        { id: 'a', name: '@cf/zai-org/glm-4.7-flash' },
        { id: 'b', name: '@cf/zai-org/glm-5.3-flash' },
      ],
    });

    const result = await discoverModels(cloudflare, { http: client, credentials });
    const byId = new Map(result.models.map((model) => [model.id, model.tier]));

    expect(byId.get('@cf/zai-org/glm-4.7-flash')).toBe('free');
    expect(byId.get('@cf/zai-org/glm-5.3-flash')).toBe('paid');
  });

  it('asks only for text generation, and hides experimental models', async () => {
    const cloudflare = aiProvider('cloudflare')!;
    const client = http({ success: true, result: [] });
    await discoverModels(cloudflare, { http: client, credentials });

    const url = String(client.request.mock.calls[0]?.[0]);
    expect(url).toContain('/accounts/acct-1/ai/models/search');
    expect(url).toContain('task=Text+Generation');
    expect(url).toContain('hide_experimental=true');
  });
});
