import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, ToolTransientError, type HttpResponse } from '@homelab/tool-sdk';
import { pexelsProvider } from './pexels.js';
import { unsplashProvider } from './unsplash.js';
import { STOCK_PROVIDERS, stockProvider } from './index.js';

function http(payload: unknown, over: Partial<HttpResponse> = {}) {
  const request = vi.fn(async (url: string) => ({
    status: 200,
    statusText: 'OK',
    headers: {},
    url,
    redirects: [],
    durationMs: 30,
    body: Buffer.from(JSON.stringify(payload)),
    ...over,
  }));
  return { request };
}

const query = { query: 'city', kind: 'photo' as const, count: 10, page: 1 };

describe('the registry', () => {
  it('offers Pexels first, because it is the only one with video', () => {
    expect(STOCK_PROVIDERS[0]?.id).toBe('pexels');
    expect(stockProvider('unsplash')?.supportsVideo).toBe(false);
    expect(stockProvider('pexels')?.supportsVideo).toBe(true);
  });

  it('gives every provider attribution guidance, because both libraries require it', () => {
    for (const provider of STOCK_PROVIDERS) {
      expect(provider.attributionGuidance.length).toBeGreaterThan(20);
    }
  });
});

describe('Pexels', () => {
  const photo = {
    id: 123,
    url: 'https://www.pexels.com/photo/123/',
    photographer: 'Jane Doe',
    photographer_url: 'https://www.pexels.com/@jane',
    width: 4000,
    height: 3000,
    alt: 'A city',
    src: { original: 'https://images.pexels.com/orig.jpg', medium: 'https://images.pexels.com/m.jpg' },
  };

  it('sends the key with no Bearer prefix', async () => {
    // Every other provider here uses Bearer, and sending it fails with a 401
    // that reads exactly like a wrong key.
    const client = http({ photos: [photo], total_results: 1 });
    await pexelsProvider.search(query, { http: client, credentials: { apiKey: 'k' } });
    expect(client.request.mock.calls[0]![1].headers.authorization).toBe('k');
  });

  it('normalises a photo, attribution included', async () => {
    const response = await pexelsProvider.search(query, {
      http: http({ photos: [photo], total_results: 1 }),
      credentials: { apiKey: 'k' },
    });
    expect(response.assets[0]).toMatchObject({
      id: '123',
      author: 'Jane Doe',
      sourceUrl: 'https://www.pexels.com/photo/123/',
      downloadUrl: 'https://images.pexels.com/orig.jpg',
      previewUrl: 'https://images.pexels.com/m.jpg',
      attribution: 'Photo by Jane Doe on Pexels',
    });
  });

  it('picks the largest MP4 rendition for a video', async () => {
    // Pexels lists every rendition from 240p up, and the first is not the best.
    const response = await pexelsProvider.search(
      { ...query, kind: 'video' },
      {
        http: http({
          videos: [
            {
              id: 9,
              url: 'https://www.pexels.com/video/9/',
              duration: 12,
              user: { name: 'Ada', url: 'https://www.pexels.com/@ada' },
              image: 'https://images.pexels.com/thumb.jpg',
              video_files: [
                { file_type: 'video/mp4', width: 640, link: 'https://small.mp4' },
                { file_type: 'video/mp4', width: 3840, link: 'https://big.mp4' },
              ],
            },
          ],
        }),
        credentials: { apiKey: 'k' },
      },
    );
    expect(response.assets[0]).toMatchObject({
      kind: 'video',
      duration: 12,
      downloadUrl: 'https://big.mp4',
      attribution: 'Video by Ada on Pexels',
    });
  });

  it('clamps the page size to what Pexels accepts', async () => {
    // Over 80 is an error, not a truncation.
    const client = http({ photos: [] });
    await pexelsProvider.search(
      { ...query, count: 200 },
      { http: client, credentials: { apiKey: 'k' } },
    );
    expect(new URL(String(client.request.mock.calls[0]![0])).searchParams.get('per_page')).toBe('80');
  });

  it('classifies a rate limit and a bad key differently', async () => {
    await expect(
      pexelsProvider.search(query, { http: http({}, { status: 429 }), credentials: {} }),
    ).rejects.toThrow(ToolTransientError);
    await expect(
      pexelsProvider.search(query, { http: http({}, { status: 401 }), credentials: {} }),
    ).rejects.toThrow(ToolPermanentError);
  });
});

describe('Unsplash', () => {
  const photo = {
    id: 'abc',
    width: 5000,
    height: 3000,
    description: 'A city',
    user: { name: 'Grace', links: { html: 'https://unsplash.com/@grace' } },
    urls: { full: 'https://images.unsplash.com/full', small: 'https://images.unsplash.com/small' },
    links: {
      html: 'https://unsplash.com/photos/abc',
      download_location: 'https://api.unsplash.com/photos/abc/download',
    },
  };

  it('sends the key as Client-ID, not Bearer', async () => {
    const client = http({ results: [photo], total: 1 });
    await unsplashProvider.search(query, { http: client, credentials: { accessKey: 'k' } });
    expect(client.request.mock.calls[0]![1].headers.authorization).toBe('Client-ID k');
  });

  it('carries the download-tracking URL, which the terms require pinging', async () => {
    const response = await unsplashProvider.search(query, {
      http: http({ results: [photo], total: 1 }),
      credentials: { accessKey: 'k' },
    });
    expect(response.assets[0]?.downloadTrackingUrl).toBe(
      'https://api.unsplash.com/photos/abc/download',
    );
  });

  it('pings the tracking URL when a download is noted', async () => {
    // Skipping this is the single most common reason production access is
    // revoked.
    const client = http({});
    const [asset] = (
      await unsplashProvider.search(query, {
        http: http({ results: [photo], total: 1 }),
        credentials: { accessKey: 'k' },
      })
    ).assets;

    await unsplashProvider.noteDownload!(asset!, { http: client, credentials: { accessKey: 'k' } });
    expect(client.request).toHaveBeenCalledWith(
      'https://api.unsplash.com/photos/abc/download',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('never fails a job because the counter ping failed', async () => {
    // The terms ask for the request, not a guarantee it was received, and
    // failing here would throw away work that succeeded.
    const client = {
      request: vi.fn(async () => {
        throw new Error('offline');
      }),
    };
    await expect(
      unsplashProvider.noteDownload!(
        { downloadTrackingUrl: 'https://x.test' } as never,
        { http: client as never, credentials: {} },
      ),
    ).resolves.toBeUndefined();
  });

  it('adds the UTM parameters the guidelines ask for', async () => {
    const response = await unsplashProvider.search(query, {
      http: http({ results: [photo], total: 1 }),
      credentials: { accessKey: 'k' },
    });
    expect(response.assets[0]?.sourceUrl).toContain('utm_source=homelab-agents');
    expect(response.assets[0]?.authorUrl).toContain('utm_medium=referral');
  });

  it('says plainly that it has no videos', async () => {
    const error = await unsplashProvider
      .search({ ...query, kind: 'video' }, { http: http({}), credentials: {} })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as ToolPermanentError).remediation).toMatch(/Pexels/);
  });

  it('tells a spent rate limit apart from a bad key, which share a status', async () => {
    // Unsplash returns 403 for both; the header is the only difference.
    await expect(
      unsplashProvider.search(query, {
        http: http({}, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
        credentials: {},
      }),
    ).rejects.toThrow(ToolTransientError);

    await expect(
      unsplashProvider.search(query, {
        http: http({}, { status: 403, headers: { 'x-ratelimit-remaining': '42' } }),
        credentials: {},
      }),
    ).rejects.toThrow(ToolPermanentError);
  });

  it('normalises to the same shape Pexels does', async () => {
    const [unsplash] = (
      await unsplashProvider.search(query, {
        http: http({ results: [photo] }),
        credentials: { accessKey: 'k' },
      })
    ).assets;
    const [pexels] = (
      await pexelsProvider.search(query, {
        http: http({ photos: [{ id: 1, src: {}, url: '', photographer: 'x' }] }),
        credentials: { apiKey: 'k' },
      })
    ).assets;

    const shape = (asset: object) => Object.keys(asset).filter((key) => key !== 'downloadTrackingUrl').sort();
    expect(shape(unsplash!)).toEqual(shape(pexels!));
  });
});
