import { pexelsProvider } from './pexels.js';
import type { StockProvider } from './provider.js';
import { unsplashProvider } from './unsplash.js';

export * from './provider.js';
export { pexelsProvider } from './pexels.js';
export { unsplashProvider } from './unsplash.js';

/**
 * The stock libraries this lab can pull footage from.
 *
 * Pexels first because it is the only one of the two with video, which is what
 * the content pipeline actually needs for b-roll.
 */
export const STOCK_PROVIDERS: readonly StockProvider[] = [pexelsProvider, unsplashProvider];

export function stockProvider(id: string): StockProvider | undefined {
  return STOCK_PROVIDERS.find((provider) => provider.id === id);
}
