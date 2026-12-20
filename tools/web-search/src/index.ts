import { z } from 'zod';
import { credential, defineTool, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { SEARCH_PROVIDERS, searchProvider } from '@homelab/search-providers';

/**
 * Search the web.
 *
 * The node knows nothing about any particular engine: it picks a provider by
 * id, hands it the query and the credential, and publishes the normalised
 * results. Swapping Brave for something else is a provider entry, not an edit
 * here — and, more importantly, a workflow that binds to `results.0.url` keeps
 * working across that swap.
 */

const providerIds = SEARCH_PROVIDERS.map((provider) => provider.id) as [string, ...string[]];

const inputSchema = z.object({
  query: ui(z.string().min(1).max(400).describe('What to search for'), {
    control: 'text',
    placeholder: 'site:example.com annual report',
  }),

  provider: ui(
    z.enum(providerIds).default(providerIds[0]).describe('Which search engine to use'),
    { control: 'select' },
  ),

  /**
   * One credential field per registered engine, shown only for the engine
   * selected above.
   *
   * A single field cannot work: a credential field names exactly one type, and
   * these are three different accounts. Generating one per provider keeps the
   * list derived from `SEARCH_PROVIDERS` — adding a fourth engine adds its
   * field with nothing here to edit — and `showWhen` means an operator still
   * sees exactly one.
   *
   * Optional in the schema and required at execute time, because a Zod schema
   * cannot express "required only when a sibling equals this".
   */
  ...Object.fromEntries(
    SEARCH_PROVIDERS.map((provider) => [
      `${provider.id}Credential`,
      ui(credential(provider.id, { label: provider.label, optional: true }), {
        control: 'credential',
        credentialType: provider.id,
        label: provider.label,
        showWhen: { field: 'provider', equals: [provider.id] },
      }),
    ]),
  ),

  count: z.number().int().min(1).max(20).default(10).describe('How many results to return'),

  safeSearch: ui(
    z.enum(['off', 'moderate', 'strict']).default('moderate').describe('Filter adult content'),
    { control: 'select' },
  ),

  language: ui(
    z.string().max(8).optional().describe('Prefer results in this language'),
    { control: 'searchable-select', optionsSource: 'languages' },
  ),

  region: ui(
    z.string().max(2).optional().describe('Prefer results from this country'),
    { control: 'searchable-select', optionsSource: 'countries' },
  ),

  freshness: ui(
    z
      .enum(['any', 'day', 'week', 'month', 'year'])
      .default('any')
      .describe('Only results newer than this'),
    { control: 'select' },
  ),

  failIfEmpty: z
    .boolean()
    .default(false)
    .describe('Fail the node when the search returns nothing'),
});

const outputSchema = z.object({
  /** Normalised, and the same shape whichever provider answered. */
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: z.string(),
      source: z.string(),
      publishedAt: z.string().optional(),
    }),
  ),
  count: z.number(),
  /** What was actually searched for, if the engine corrected the query. */
  query: z.string(),
  provider: z.string(),
});

export const webSearchTool = defineTool({
  id: 'search.web',
  name: 'Web Search',
  version: '1.0.0',
  description: 'Search the web and return structured results.',
  category: 'network',
  inputSchema,
  outputSchema,

  timeoutMs: 40_000,
  retry: { attempts: 3, backoffMs: 2000 },
  // A search has no side effect, so repeating it is safe.
  idempotent: true,
  node: { icon: 'Search', brand: 'serper', brandField: 'provider' },

  async healthCheck() {
    // Reachability is the provider's, and testing it here would spend the
    // operator's quota on every health sweep. The credential's own connection
    // test is where that question belongs.
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const provider = searchProvider(input.provider);
    if (!provider) {
      throw new ToolPermanentError(`No search provider "${input.provider}" is registered`);
    }

    const credentialId = (input as Record<string, unknown>)[`${provider.id}Credential`];
    if (typeof credentialId !== 'string' || !credentialId) {
      throw new ToolPermanentError(
        `This node has no ${provider.label} credential selected.`,
        undefined,
        {
          remediation: `Choose a ${provider.label} credential on this node, or add one in Settings → Integrations.`,
        },
      );
    }

    const credentials = await ctx.credentials.get(credentialId, provider.id);

    ctx.logger.info('Searching', {
      provider: provider.id,
      count: input.count,
      // The query itself is logged: it is the operator's own input and the
      // single most useful thing when a search returns something surprising.
      query: input.query,
    });

    const response = await provider.search(
      {
        query: input.query,
        count: input.count,
        safeSearch: input.safeSearch,
        language: input.language,
        region: input.region,
        freshness: input.freshness,
      },
      { http: ctx.http, credentials, signal: ctx.signal },
    );

    if (input.failIfEmpty && response.results.length === 0) {
      throw new ToolPermanentError(`"${input.query}" returned no results`, undefined, {
        remediation: 'Broaden the query, or turn off "Fail if empty" to let the workflow continue.',
      });
    }

    ctx.logger.info('Search complete', { results: response.results.length });

    return toolResult(
      {
        results: response.results,
        count: response.results.length,
        query: response.query,
        provider: response.provider,
      },
      {
        metadata: { provider: provider.label, ...response.detail },
        metrics: { resultCount: response.results.length },
      },
    );
  },
});

export default webSearchTool;
