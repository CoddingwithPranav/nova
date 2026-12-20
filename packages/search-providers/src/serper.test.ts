import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, ToolTransientError, type HttpResponse } from '@homelab/tool-sdk';
import { serperProvider } from './serper.js';
import { tavilyProvider } from './tavily.js';
import { SEARCH_PROVIDERS, searchProvider } from './index.js';

function http(payload: unknown, over: Partial<HttpResponse> = {}) {
  const request = vi.fn(async (url: string) => ({
    status: 200,
    statusText: 'OK',
    headers: {},
    url,
    redirects: [],
    durationMs: 40,
    body: Buffer.from(JSON.stringify(payload)),
    ...over,
  }));
  return { request };
}

const query = { query: 'ai agents', count: 5, safeSearch: 'moderate' as const };

describe('the registry', () => {
  it('offers Serper first, as the most generous free tier still standing', () => {
    // The node's provider enum defaults to index 0, so this ordering is the
    // default a workflow gets when nobody chooses.
    expect(SEARCH_PROVIDERS[0]?.id).toBe('serper');
    expect(SEARCH_PROVIDERS.map((provider) => provider.id)).toEqual(['serper', 'tavily']);
  });

  it('finds each provider by the id its credential type uses', () => {
    for (const provider of SEARCH_PROVIDERS) {
      expect(searchProvider(provider.id)).toBe(provider);
    }
  });
});

describe('Serper', () => {
  const payload = {
    searchParameters: { q: 'ai agents' },
    organic: [
      {
        title: '<b>AI</b> agents',
        link: 'https://example.com/a',
        snippet: 'A <b>snippet</b>',
        date: '2026-08-01',
      },
      { title: 'No link' },
    ],
    credits: 1,
  };

  it('sends the key in X-API-KEY, not an Authorization header', async () => {
    const client = http(payload);
    await serperProvider.search(query, { http: client, credentials: { apiKey: 'k' } });

    const [, options] = client.request.mock.calls[0]!;
    expect(options.headers['x-api-key']).toBe('k');
    expect(options.headers['authorization']).toBeUndefined();
  });

  it('normalises results and strips the highlight markup', async () => {
    const response = await serperProvider.search(query, {
      http: http(payload),
      credentials: { apiKey: 'k' },
    });

    expect(response.results).toEqual([
      {
        title: 'AI agents',
        url: 'https://example.com/a',
        snippet: 'A snippet',
        source: 'example.com',
        publishedAt: '2026-08-01',
      },
    ]);
  });

  it('drops a relative date rather than passing it off as a timestamp', async () => {
    // Serper reports "2 days ago". `publishedAt` promises ISO 8601, and a
    // workflow comparing dates would silently get nonsense.
    const response = await serperProvider.search(query, {
      http: http({ organic: [{ title: 'x', link: 'https://a.test/', date: '2 days ago' }] }),
      credentials: { apiKey: 'k' },
    });
    expect(response.results[0]?.publishedAt).toBeUndefined();
  });

  it('translates freshness into Google’s tbs filter', async () => {
    const client = http(payload);
    await serperProvider.search(
      { ...query, freshness: 'week' },
      { http: client, credentials: { apiKey: 'k' } },
    );
    expect(JSON.parse(String(client.request.mock.calls[0]![1].body)).tbs).toBe('qdr:w');
  });

  it('treats an exhausted account as permanent, not worth three attempts', async () => {
    const error = await serperProvider
      .search(query, { http: http({ message: 'Not enough credits' }, { status: 402 }), credentials: {} })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as ToolPermanentError).remediation).toMatch(/another provider/);
  });

  it('treats a rate limit as transient, and says how long to wait', async () => {
    const error = await serperProvider
      .search(query, {
        http: http({}, { status: 429, headers: { 'retry-after': '20' } }),
        credentials: {},
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as Error).message).toMatch(/about 20s/);
  });
});

describe('Tavily', () => {
  const payload = {
    query: 'ai agents',
    results: [
      {
        title: 'Agents',
        url: 'https://example.com/b',
        content: 'Extracted prose, not an HTML snippet.',
        published_date: '2026-07-30',
      },
    ],
    response_time: 1.2,
  };

  it('never asks for the two-credit search depth', async () => {
    // A node running on a schedule should not quietly spend double.
    const client = http(payload);
    await tavilyProvider.search(query, { http: client, credentials: { apiKey: 'k' } });
    expect(JSON.parse(String(client.request.mock.calls[0]![1].body)).search_depth).toBe('basic');
  });

  it('clamps the count to the ceiling Tavily accepts', async () => {
    // Over 20 is an error rather than a truncation.
    const client = http(payload);
    await tavilyProvider.search(
      { ...query, count: 50 },
      { http: client, credentials: { apiKey: 'k' } },
    );
    expect(JSON.parse(String(client.request.mock.calls[0]![1].body)).max_results).toBe(20);
  });

  it('returns the extracted prose as the snippet', async () => {
    const response = await tavilyProvider.search(query, {
      http: http(payload),
      credentials: { apiKey: 'k' },
    });
    expect(response.results[0]).toMatchObject({
      snippet: 'Extracted prose, not an HTML snippet.',
      source: 'example.com',
      publishedAt: '2026-07-30',
    });
  });

  it('normalises to the same shape Serper does', async () => {
    // The point of the interface: a workflow cannot tell which engine answered.
    const [serper, tavily] = await Promise.all([
      serperProvider.search(query, {
        http: http({ organic: [{ title: 'x', link: 'https://a.test/' }] }),
        credentials: { apiKey: 'k' },
      }),
      tavilyProvider.search(query, {
        http: http({ results: [{ title: 'x', url: 'https://a.test/' }] }),
        credentials: { apiKey: 'k' },
      }),
    ]);
    expect(Object.keys(serper.results[0]!).sort()).toEqual(Object.keys(tavily.results[0]!).sort());
  });

  it('treats a spent plan as permanent', async () => {
    const error = await tavilyProvider
      .search(query, {
        http: http({ detail: { error: 'plan limit reached' } }, { status: 432 }),
        credentials: {},
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
  });

  it('reads the Retry-After Tavily reliably sends', async () => {
    const error = await tavilyProvider
      .search(query, {
        http: http({}, { status: 429, headers: { 'retry-after': '15' } }),
        credentials: {},
      })
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/about 15s/);
  });
});
