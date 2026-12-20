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
 * Pexels.
 *
 * Photos and videos, one key, 200 requests an hour.
 *
 * > **The key goes in a bare `Authorization` header with no `Bearer` prefix.**
 * > Every other provider in this repo uses `Bearer`, and sending it here fails
 * > with a 401 that reads exactly like a wrong key.
 */

const PHOTO_API = 'https://api.pexels.com/v1';
const VIDEO_API = 'https://api.pexels.com/videos';

export const pexelsProvider: StockProvider = {
  id: 'pexels',
  label: 'Pexels',
  supportsVideo: true,
  attributionGuidance:
    'Credit the photographer and link to Pexels — for example "Photo by Jane Doe on Pexels".',

  async search(query: StockQuery, context: StockProviderCtx): Promise<StockResponse> {
    const base = query.kind === 'video' ? VIDEO_API : PHOTO_API;
    const url = new URL(`${base}/search`);
    url.searchParams.set('query', query.query);
    // 80 is Pexels' ceiling; asking for more is an error, not a truncation.
    url.searchParams.set('per_page', String(Math.min(query.count, 80)));
    url.searchParams.set('page', String(query.page));
    if (query.orientation) url.searchParams.set('orientation', query.orientation);
    if (query.color && query.kind === 'photo') url.searchParams.set('color', query.color);

    const payload = await call(url.toString(), context);
    const items = (payload[query.kind === 'video' ? 'videos' : 'photos'] as unknown[]) ?? [];

    return {
      assets: items.map((item) => toAsset(item as Record<string, unknown>, query.kind)),
      total: Number(payload['total_results'] ?? items.length),
      provider: 'pexels',
    };
  },

  async get(id: string, kind: 'photo' | 'video', context: StockProviderCtx): Promise<StockAsset> {
    const url =
      kind === 'video'
        ? `${VIDEO_API}/videos/${encodeURIComponent(id)}`
        : `${PHOTO_API}/photos/${encodeURIComponent(id)}`;
    return toAsset(await call(url, context), kind);
  },
};

async function call(url: string, context: StockProviderCtx): Promise<Record<string, unknown>> {
  const response = await context.http.request(url, {
    method: 'GET',
    // No `Bearer`. See the note at the top of this file.
    headers: { authorization: context.credentials['apiKey'] ?? '' },
    ...(context.signal ? { signal: context.signal } : {}),
    timeoutMs: 30_000,
    maxResponseBytes: 8 * 1024 * 1024,
  });

  const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');

  if (response.status === 401 || response.status === 403) {
    throw new ToolPermanentError('Pexels rejected the API key', undefined, {
      remediation: 'Check the Pexels credential in Settings → Integrations and test it.',
    });
  }
  if (response.status === 429) {
    const wait = rateLimitWait({ attempt: 1, headers: response.headers });
    throw new ToolTransientError(
      `Pexels is rate limiting this key — retry in about ${Math.ceil(wait.waitMs / 1000)}s`,
      undefined,
      { remediation: 'Pexels allows 200 requests an hour and 20,000 a month.' },
    );
  }
  if (response.status === 404) {
    throw new ToolPermanentError('That Pexels asset does not exist.', undefined, {
      remediation: 'Check the id.',
    });
  }
  if (response.status >= 500) throw new ToolTransientError(`Pexels answered ${response.status}`);
  if (response.status !== 200) throw new ToolPermanentError(`Pexels answered ${response.status}`);

  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new ToolTransientError('Pexels returned a body that was not JSON');
  }
}

function toAsset(item: Record<string, unknown>, kind: 'photo' | 'video'): StockAsset {
  const author = String(item['photographer'] ?? item['user'] ?? '');
  const authorName =
    typeof item['user'] === 'object' && item['user'] !== null
      ? String((item['user'] as Record<string, unknown>)['name'] ?? '')
      : author;

  if (kind === 'video') {
    const files = (item['video_files'] as Array<Record<string, unknown>> | undefined) ?? [];
    // The largest MP4, which is what a video project wants. Pexels lists every
    // rendition from 240p up, and the first is not the best.
    const best = [...files]
      .filter((file) => String(file['file_type'] ?? '').includes('mp4'))
      .sort((a, b) => Number(b['width'] ?? 0) - Number(a['width'] ?? 0))[0];

    return {
      id: String(item['id'] ?? ''),
      kind: 'video',
      sourceUrl: String(item['url'] ?? ''),
      author: authorName,
      authorUrl: String(item['user_url'] ?? (item['user'] as Record<string, unknown>)?.['url'] ?? ''),
      width: Number(item['width'] ?? 0),
      height: Number(item['height'] ?? 0),
      duration: Number(item['duration'] ?? 0),
      previewUrl: String(item['image'] ?? ''),
      downloadUrl: String(best?.['link'] ?? ''),
      description: '',
      provider: 'pexels',
      attribution: `Video by ${authorName} on Pexels`,
    };
  }

  const sources = (item['src'] as Record<string, unknown> | undefined) ?? {};
  return {
    id: String(item['id'] ?? ''),
    kind: 'photo',
    sourceUrl: String(item['url'] ?? ''),
    author: authorName,
    authorUrl: String(item['photographer_url'] ?? ''),
    width: Number(item['width'] ?? 0),
    height: Number(item['height'] ?? 0),
    duration: 0,
    previewUrl: String(sources['medium'] ?? sources['small'] ?? ''),
    downloadUrl: String(sources['original'] ?? sources['large2x'] ?? ''),
    description: String(item['alt'] ?? ''),
    provider: 'pexels',
    attribution: `Photo by ${authorName} on Pexels`,
  };
}
