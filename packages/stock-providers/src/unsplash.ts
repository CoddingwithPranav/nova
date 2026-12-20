import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import { rateLimitWait } from '@homelab/shared';
import type {
  StockAsset,
  StockProvider,
  StockProviderCtx,
  StockQuery,
  StockResponse,
} from './provider.js';

/**
 * Unsplash. Photos only.
 *
 * Two things about this API are unusual and both are easy to get wrong:
 *
 * 1. **The key goes in `Authorization: Client-ID <key>`**, not `Bearer`.
 * 2. **Every *use* of a photo must ping `links.download_location`.** It is a
 *    pure event endpoint that increments a counter, it is a condition of the
 *    API terms, and skipping it is the single most common reason production
 *    access is revoked. `noteDownload` exists for exactly this, and the node
 *    calls it after the bytes have been fetched.
 */

const API = 'https://api.unsplash.com';

export const unsplashProvider: StockProvider = {
  id: 'unsplash',
  label: 'Unsplash',
  supportsVideo: false,
  attributionGuidance:
    'Credit the photographer and Unsplash with links back, as the API guidelines require.',

  async search(query: StockQuery, context: StockProviderCtx): Promise<StockResponse> {
    if (query.kind === 'video') {
      throw new ToolPermanentError('Unsplash has no videos.', undefined, {
        remediation: 'Use Pexels for video, or switch this node to photos.',
      });
    }

    const url = new URL(`${API}/search/photos`);
    url.searchParams.set('query', query.query);
    url.searchParams.set('per_page', String(Math.min(query.count, 30)));
    url.searchParams.set('page', String(query.page));
    if (query.orientation) url.searchParams.set('orientation', query.orientation);
    if (query.color) url.searchParams.set('color', query.color);

    const payload = await call(url.toString(), context);
    const results = (payload['results'] as unknown[]) ?? [];

    return {
      assets: results.map((item) => toAsset(item as Record<string, unknown>)),
      total: Number(payload['total'] ?? results.length),
      provider: 'unsplash',
    };
  },

  async get(id: string, kind: 'photo' | 'video', context: StockProviderCtx): Promise<StockAsset> {
    if (kind === 'video') throw new ToolPermanentError('Unsplash has no videos.');
    return toAsset(await call(`${API}/photos/${encodeURIComponent(id)}`, context));
  },

  async noteDownload(asset: StockAsset, context: StockProviderCtx): Promise<void> {
    if (!asset.downloadTrackingUrl) return;

    // Best effort. It counts against the hourly budget, so it is a real cost —
    // but failing the job over a counter would throw away work that succeeded,
    // and the terms ask for the request, not for a guarantee it was received.
    await context.http
      .request(asset.downloadTrackingUrl, {
        method: 'GET',
        headers: { authorization: `Client-ID ${context.credentials['accessKey'] ?? ''}` },
        ...(context.signal ? { signal: context.signal } : {}),
        timeoutMs: 15_000,
        maxResponseBytes: 64 * 1024,
      })
      .catch(() => undefined);
  },
};

async function call(url: string, context: StockProviderCtx): Promise<Record<string, unknown>> {
  const response = await context.http.request(url, {
    method: 'GET',
    headers: {
      // `Client-ID`, not `Bearer`. See the note at the top of this file.
      authorization: `Client-ID ${context.credentials['accessKey'] ?? ''}`,
      'accept-version': 'v1',
    },
    ...(context.signal ? { signal: context.signal } : {}),
    timeoutMs: 30_000,
    maxResponseBytes: 8 * 1024 * 1024,
  });

  const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');

  if (response.status === 401 || response.status === 403) {
    // Unsplash returns 403 for a spent rate limit as well as a bad key, and
    // the header is the only way to tell them apart.
    if (response.headers['x-ratelimit-remaining'] === '0') {
      throw new ToolTransientError('Unsplash rate limit reached.', undefined, {
        remediation:
          'A demo application is limited to 50 requests an hour. Apply for production access to raise it to 5,000.',
      });
    }
    throw new ToolPermanentError('Unsplash rejected the access key', undefined, {
      remediation: 'Check the Unsplash credential in Settings → Integrations and test it.',
    });
  }
  if (response.status === 429) {
    const wait = rateLimitWait({ attempt: 1, headers: response.headers });
    throw new ToolTransientError(
      `Unsplash is rate limiting — retry in about ${Math.ceil(wait.waitMs / 1000)}s`,
    );
  }
  if (response.status === 404) {
    throw new ToolPermanentError('That Unsplash photo does not exist.');
  }
  if (response.status >= 500) throw new ToolTransientError(`Unsplash answered ${response.status}`);
  if (response.status !== 200) throw new ToolPermanentError(`Unsplash answered ${response.status}`);

  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new ToolTransientError('Unsplash returned a body that was not JSON');
  }
}

function toAsset(item: Record<string, unknown>): StockAsset {
  const user = (item['user'] as Record<string, unknown> | undefined) ?? {};
  const urls = (item['urls'] as Record<string, unknown> | undefined) ?? {};
  const links = (item['links'] as Record<string, unknown> | undefined) ?? {};
  const userLinks = (user['links'] as Record<string, unknown> | undefined) ?? {};
  const author = String(user['name'] ?? 'Unknown');

  // The guidelines ask for UTM parameters on the credit links.
  const utm = 'utm_source=homelab-agents&utm_medium=referral';

  return {
    id: String(item['id'] ?? ''),
    kind: 'photo',
    sourceUrl: `${String(links['html'] ?? '')}?${utm}`,
    author,
    authorUrl: `${String(userLinks['html'] ?? '')}?${utm}`,
    width: Number(item['width'] ?? 0),
    height: Number(item['height'] ?? 0),
    duration: 0,
    previewUrl: String(urls['small'] ?? urls['thumb'] ?? ''),
    // `raw`/`full` are the originals; `regular` is 1080px wide and is what a
    // thumbnail or a b-roll still actually needs.
    downloadUrl: String(urls['full'] ?? urls['regular'] ?? ''),
    description: String(item['description'] ?? item['alt_description'] ?? ''),
    provider: 'unsplash',
    attribution: `Photo by ${author} on Unsplash`,
    downloadTrackingUrl: String(links['download_location'] ?? '') || undefined,
  };
}
