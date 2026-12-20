import type { SearchProvider } from './provider.js';
import { serperProvider } from './serper.js';
import { tavilyProvider } from './tavily.js';

export * from './provider.js';
export { serperProvider } from './serper.js';
export { tavilyProvider } from './tavily.js';

/**
 * The providers this lab can search with.
 *
 * One entry per provider, and the node's dropdown is built from it — so adding
 * a self-hosted SearXNG is a line here plus a credential type, with no change
 * to the node.
 *
 * **Serper first.** Its 2 500 free searches are the most generous tier still
 * standing. Tavily sits behind it as the model-shaped option: it returns
 * extracted prose rather than HTML snippets, which is what the node after a
 * search usually wants.
 */
export const SEARCH_PROVIDERS: readonly SearchProvider[] = [
  serperProvider,
  tavilyProvider,
];

export function searchProvider(id: string): SearchProvider | undefined {
  return SEARCH_PROVIDERS.find((provider) => provider.id === id);
}
