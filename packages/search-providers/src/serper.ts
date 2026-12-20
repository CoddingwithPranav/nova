import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import { rateLimitWait } from '@homelab/shared';
import {
  hostOf,
  stripHighlights,
  type SearchProvider,
  type SearchQuery,
  type SearchResponse,
} from './provider.js';

/**
 * Serper — Google's index behind a small JSON API.
 *
 * The most generous free tier still standing at the time of writing: 2 500
 * searches, granted once, with no card. Brave's free tier — which the Web
 * Search node was built against — was withdrawn in February 2026, so this is
 * the sensible default for a lab.
 *
 * The key goes in `X-API-KEY`, not an `Authorization` header.
 */

const ENDPOINT = 'https://google.serper.dev/search';

interface SerperPayload {
  searchParameters?: { q?: string };
  organic?: Array<{
    title?: string;
    link?: string;
    snippet?: string;
    date?: string;
    position?: number;
  }>;
  credits?: number;
  message?: string;
}

export const serperProvider: SearchProvider = {
  id: 'serper',
  label: 'Serper (Google)',

  async search(query: SearchQuery, { http, credentials, signal }): Promise<SearchResponse> {
    const response = await http.request(ENDPOINT, {
      method: 'POST',
      headers: {
        'x-api-key': credentials['apiKey'] ?? '',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        q: query.query,
        num: Math.min(query.count, 100),
        ...(query.region ? { gl: query.region.toLowerCase() } : {}),
        ...(query.language ? { hl: query.language } : {}),
        ...(query.freshness && query.freshness !== 'any'
          ? { tbs: freshnessToTbs(query.freshness) }
          : {}),
      }),
      ...(signal ? { signal } : {}),
      timeoutMs: 30_000,
      maxResponseBytes: 8 * 1024 * 1024,
    });

    const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
    let payload: SerperPayload = {};
    try {
      payload = JSON.parse(raw) as SerperPayload;
    } catch {
      if (response.status === 200) {
        throw new ToolTransientError('Serper returned a body that was not JSON');
      }
    }

    assertOk(response.status, response.headers, payload);

    return {
      results: (payload.organic ?? [])
        .filter((result) => typeof result.link === 'string')
        .map((result) => ({
          title: stripHighlights(result.title ?? ''),
          url: result.link!,
          snippet: stripHighlights(result.snippet ?? ''),
          source: hostOf(result.link!),
          // Serper reports a human date ("2 days ago") rather than an ISO one.
          // `publishedAt` promises ISO 8601, so a relative string is dropped
          // rather than passed off as a timestamp workflows could compare.
          ...(isIsoDate(result.date) ? { publishedAt: result.date } : {}),
        })),
      query: payload.searchParameters?.q ?? query.query,
      provider: 'serper',
      detail: { creditsUsed: payload.credits ?? null },
    };
  },
};

function assertOk(
  status: number,
  headers: Record<string, string>,
  payload: SerperPayload,
): void {
  if (status === 200) return;
  const stated = payload.message;

  if (status === 401 || status === 403) {
    throw new ToolPermanentError(stated ?? 'Serper rejected the API key', undefined, {
      remediation: 'Check the Serper credential in Settings → Integrations and test it.',
    });
  }
  if (status === 402) {
    throw new ToolPermanentError(stated ?? 'The Serper account is out of credits', undefined, {
      remediation: 'Top up at serper.dev, or switch this node to another provider.',
    });
  }
  if (status === 429) {
    const wait = rateLimitWait({ attempt: 1, headers });
    throw new ToolTransientError(
      `Serper is rate limiting this key — retry in about ${Math.ceil(wait.waitMs / 1000)}s`,
    );
  }
  if (status >= 500) throw new ToolTransientError(stated ?? `Serper answered ${status}`);

  throw new ToolPermanentError(stated ?? `Serper answered ${status}`, undefined, {
    remediation: 'Check the search terms on this node.',
  });
}

/** Google's `tbs` recency filter: `qdr:d`, `qdr:w`, `qdr:m`, `qdr:y`. */
function freshnessToTbs(freshness: 'day' | 'week' | 'month' | 'year'): string {
  return `qdr:${freshness.charAt(0)}`;
}

function isIsoDate(value: string | undefined): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value);
}
