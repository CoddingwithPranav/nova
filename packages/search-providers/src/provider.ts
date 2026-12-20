import type { HttpClient } from '@homelab/tool-sdk';

/**
 * The search contract every provider satisfies.
 *
 * A node asks for results; it never learns which vendor answered. That is what
 * makes swapping Brave for Tavily, SearXNG or anything else a registry entry
 * rather than an edit to the node — and what stops a provider's response shape
 * leaking into workflow bindings, where it would become a compatibility
 * promise nobody meant to make.
 */

export interface SearchQuery {
  query: string;
  /** How many results to ask for. Providers clamp to their own ceiling. */
  count: number;
  safeSearch: 'off' | 'moderate' | 'strict';
  /** ISO 639-1, e.g. `en`. Undefined lets the provider decide. */
  language?: string | undefined;
  /** ISO 3166-1 alpha-2, e.g. `IN`. Undefined lets the provider decide. */
  region?: string | undefined;
  /** Only results newer than this, where the provider supports it. */
  freshness?: 'day' | 'week' | 'month' | 'year' | 'any';
}

/**
 * One result, normalised.
 *
 * Deliberately the small set every engine agrees on. A field only one provider
 * returns would be a field workflows bind to and then lose when the provider
 * changes, which is exactly the coupling this interface exists to prevent.
 */
export interface SearchResult {
  title: string;
  url: string;
  /** The engine's snippet, with any highlight markup stripped. */
  snippet: string;
  /** The display host, e.g. `en.wikipedia.org`. */
  source: string;
  /** ISO 8601, when the engine reports one. */
  publishedAt?: string | undefined;
}

export interface SearchResponse {
  results: SearchResult[];
  /** What the provider actually searched for, if it corrected the query. */
  query: string;
  provider: string;
  /** Free-form, for the run view. Never bound to by a workflow. */
  detail: Record<string, unknown>;
}

export interface SearchProvider {
  /** Matches the credential type a node asks for. */
  readonly id: string;
  readonly label: string;
  search(
    query: SearchQuery,
    context: { http: HttpClient; credentials: Record<string, string>; signal?: AbortSignal },
  ): Promise<SearchResponse>;
}

/** Strips the `<strong>` highlighting engines put in their snippets. */
export function stripHighlights(text: string): string {
  return text
    .replace(/<\/?(?:strong|b|em|i|mark)>/gi, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** The display host for a result URL, without a leading `www.`. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}
