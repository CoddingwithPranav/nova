import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import { rateLimitWait } from '@homelab/shared';
import { hostOf, type SearchProvider, type SearchQuery, type SearchResponse } from './provider.js';

/**
 * Tavily.
 *
 * Built for feeding language models rather than people: it returns cleaned
 * page content alongside each result, and optionally a direct answer. That
 * makes it the natural fallback behind a general web index when the next node
 * is a model rather than a person.
 *
 * `include_answer` is deliberately not exposed. The `SearchResult` shape is the
 * small set every engine agrees on, and a field only Tavily returns would
 * become a binding workflows depend on and lose the moment the provider
 * changes — the coupling this interface exists to prevent.
 */

const ENDPOINT = 'https://api.tavily.com/search';

interface TavilyPayload {
  query?: string;
  results?: Array<{
    title?: string;
    url?: string;
    content?: string;
    published_date?: string;
    score?: number;
  }>;
  response_time?: number;
  detail?: { error?: string };
  error?: string;
}

export const tavilyProvider: SearchProvider = {
  id: 'tavily',
  label: 'Tavily',

  async search(query: SearchQuery, { http, credentials, signal }): Promise<SearchResponse> {
    const response = await http.request(ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credentials['apiKey'] ?? ''}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        query: query.query,
        // 20 is Tavily's ceiling; asking for more is an error rather than a
        // truncation, so it is clamped here.
        max_results: Math.min(query.count, 20),
        // `basic` costs one credit, `advanced` costs two. A search node run on
        // a schedule should not quietly spend double.
        search_depth: 'basic',
        topic: 'general',
        ...(query.freshness && query.freshness !== 'any'
          ? { time_range: freshnessToRange(query.freshness) }
          : {}),
        ...(query.region ? { country: query.region.toLowerCase() } : {}),
        ...(query.language ? { language: query.language } : {}),
      }),
      ...(signal ? { signal } : {}),
      timeoutMs: 30_000,
      maxResponseBytes: 8 * 1024 * 1024,
    });

    const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
    let payload: TavilyPayload = {};
    try {
      payload = JSON.parse(raw) as TavilyPayload;
    } catch {
      if (response.status === 200) {
        throw new ToolTransientError('Tavily returned a body that was not JSON');
      }
    }

    assertOk(response.status, response.headers, payload);

    return {
      results: (payload.results ?? [])
        .filter((result) => typeof result.url === 'string')
        .map((result) => ({
          title: result.title ?? '',
          url: result.url!,
          // Tavily's `content` is already extracted prose, not an HTML snippet,
          // so there is no highlight markup to strip.
          snippet: (result.content ?? '').trim(),
          source: hostOf(result.url!),
          ...(result.published_date ? { publishedAt: result.published_date } : {}),
        })),
      query: payload.query ?? query.query,
      provider: 'tavily',
      detail: { responseTimeMs: payload.response_time ?? null },
    };
  },
};

function assertOk(
  status: number,
  headers: Record<string, string>,
  payload: TavilyPayload,
): void {
  if (status === 200) return;
  const stated = payload.detail?.error ?? payload.error;

  if (status === 401 || status === 403) {
    throw new ToolPermanentError(stated ?? 'Tavily rejected the API key', undefined, {
      remediation: 'Check the Tavily credential in Settings → Integrations and test it.',
    });
  }
  if (status === 432 || status === 433) {
    // Tavily's own codes for a spent plan. A retry cannot help.
    throw new ToolPermanentError(stated ?? 'The Tavily plan is out of credits', undefined, {
      remediation: 'Top up at tavily.com, or switch this node to another provider.',
    });
  }
  if (status === 429) {
    // Tavily is one of the few providers that reliably sends `retry-after`.
    const wait = rateLimitWait({ attempt: 1, headers });
    throw new ToolTransientError(
      `Tavily is rate limiting this key — retry in about ${Math.ceil(wait.waitMs / 1000)}s`,
    );
  }
  if (status >= 500) throw new ToolTransientError(stated ?? `Tavily answered ${status}`);

  throw new ToolPermanentError(stated ?? `Tavily answered ${status}`, undefined, {
    remediation: 'Check the search terms on this node.',
  });
}

function freshnessToRange(freshness: 'day' | 'week' | 'month' | 'year'): string {
  return freshness;
}
