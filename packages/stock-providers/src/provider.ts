import type { HttpClient } from '@homelab/tool-sdk';

/**
 * The stock-media contract every provider satisfies.
 *
 * A node asks for photos or videos; it never learns which library answered.
 * Same shape, and same reasoning, as `SearchProvider` one package over — a
 * field only Pexels returns would become a binding workflows depend on and lose
 * the moment the provider changes.
 *
 * **Attribution is part of the contract, not an afterthought.** Both libraries
 * require credit, and Unsplash revokes production access over it. Carrying
 * `author`, `sourceUrl` and `attribution` on every result means the obligation
 * survives into the finished video's provenance rather than being something a
 * workflow author has to remember.
 */

export interface StockQuery {
  query: string;
  kind: 'photo' | 'video';
  count: number;
  page: number;
  orientation?: 'landscape' | 'portrait' | 'square' | undefined;
  /** A hex colour or a named one, where the provider supports it. */
  color?: string | undefined;
}

export interface StockAsset {
  id: string;
  kind: 'photo' | 'video';
  /** The page a human should be sent to. Required for attribution. */
  sourceUrl: string;
  author: string;
  authorUrl: string;
  width: number;
  height: number;
  /** Seconds, for a video. Zero for a photo. */
  duration: number;
  /** A small image to look at without downloading the asset. */
  previewUrl: string;
  /** What `download` actually fetches. */
  downloadUrl: string;
  description: string;
  provider: string;
  /** The credit line to put in a description. */
  attribution: string;
  /**
   * Unsplash requires a request to this URL whenever a photo is actually used.
   * Absent for providers that do not.
   */
  downloadTrackingUrl?: string | undefined;
}

export interface StockResponse {
  assets: StockAsset[];
  total: number;
  provider: string;
}

export interface StockProviderCtx {
  http: HttpClient;
  credentials: Record<string, string>;
  signal?: AbortSignal | undefined;
}

export interface StockProvider {
  /** Matches the credential type a node asks for. */
  readonly id: string;
  readonly label: string;
  readonly supportsVideo: boolean;
  readonly attributionGuidance: string;
  search(query: StockQuery, context: StockProviderCtx): Promise<StockResponse>;
  get(id: string, kind: 'photo' | 'video', context: StockProviderCtx): Promise<StockAsset>;
  /**
   * Called after an asset's bytes have been fetched.
   *
   * Unsplash uses it to count a download, which is a **condition of its API
   * terms** and the single most common reason production access is revoked.
   * Providers with no such requirement leave it undefined.
   */
  noteDownload?(asset: StockAsset, context: StockProviderCtx): Promise<void>;
}
