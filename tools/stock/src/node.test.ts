import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { resolveToolManifest, ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { stockProvider } from '@homelab/stock-providers';
import { defineStockNode } from './node.js';
import { stockNodes } from './index.js';

const pexels = defineStockNode(stockProvider('pexels')!);
const unsplash = defineStockNode(stockProvider('unsplash')!);

const PHOTO = {
  id: '123',
  url: 'https://www.pexels.com/photo/123/',
  photographer: 'Jane Doe',
  photographer_url: 'https://www.pexels.com/@jane',
  width: 4000,
  height: 3000,
  alt: 'A city',
  src: { original: 'https://images.pexels.com/orig.jpg', medium: 'https://images.pexels.com/m.jpg' },
};

function ctx(payload: unknown, over: Record<string, unknown> = {}): ToolContext {
  const request = vi.fn(async (url: string) => {
    // The CDN fetch is a stream; the API call is a body.
    if (url.includes('images.pexels.com') || url.includes('images.unsplash.com')) {
      return {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'image/jpeg' },
        url,
        redirects: [],
        durationMs: 80,
        stream: Readable.from([Buffer.from('bytes')]),
      };
    }
    return {
      status: 200,
      statusText: 'OK',
      headers: {},
      url,
      redirects: [],
      durationMs: 20,
      body: Buffer.from(JSON.stringify(payload)),
    };
  });

  return {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    http: { request },
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    credentials: { get: vi.fn(async () => ({ apiKey: 'k', accessKey: 'k' })) },
    reportProgress: vi.fn(async () => undefined),
    saveArtifact: vi.fn(async () => ({
      id: 'art-1',
      filename: 'pexels-123.jpg',
      kind: 'IMAGE' as const,
      mimeType: 'image/jpeg',
      bytes: 5,
    })),
    readArtifact: vi.fn(),
    ...over,
  } as unknown as ToolContext;
}

describe('the generated node', () => {
  it('takes its id and credential from the provider', () => {
    expect(resolveToolManifest(pexels).id).toBe('pexels');
    expect(JSON.stringify(resolveToolManifest(pexels).inputSchema)).toContain(
      '"credentialType":"pexels"',
    );
  });

  it('offers video operations only where the library has video', () => {
    const options = (schema: unknown) => JSON.stringify(schema);
    expect(options(resolveToolManifest(pexels).inputSchema)).toContain('Search videos');
    expect(options(resolveToolManifest(unsplash).inputSchema)).not.toContain('Search videos');
  });

  it('is derived from the provider registry, one node each', () => {
    expect(stockNodes.map((tool) => tool.id)).toEqual(['pexels', 'unsplash']);
  });
});

describe('searching', () => {
  it('returns metadata and downloads nothing', async () => {
    // Pulling twenty full-resolution videos to answer a query would spend the
    // rate limit, the disk and several minutes on nineteen nobody wanted.
    const context = ctx({ photos: [PHOTO], total_results: 1 });
    const result = (await pexels.execute(
      pexels.inputSchema.parse({ apiKey: 'c', operation: 'searchPhotos', query: 'city' }),
      context,
    )) as { output: { assets: unknown[]; file: null } };

    expect(result.output.assets).toHaveLength(1);
    expect(result.output.file).toBeNull();
    expect(context.saveArtifact).not.toHaveBeenCalled();
  });

  it('repeats the attribution requirement on every search', async () => {
    // It reaches whoever writes the description, rather than living only in a
    // doc page.
    const result = (await pexels.execute(
      pexels.inputSchema.parse({ apiKey: 'c', operation: 'searchPhotos', query: 'city' }),
      ctx({ photos: [PHOTO] }),
    )) as { metadata: Record<string, unknown> };
    expect(String(result.metadata['attribution'])).toMatch(/Credit the photographer/);
  });

  it('needs a query, and says which field', async () => {
    const error = await pexels
      .execute(pexels.inputSchema.parse({ apiKey: 'c', operation: 'searchPhotos' }), ctx({}))
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/needs "query"/);
  });
});

describe('downloading', () => {
  it('streams the asset into storage with its credit attached', async () => {
    // The attribution is written onto the artifact, so it survives into the
    // finished video's provenance rather than living only in this job's output.
    const context = ctx(PHOTO);
    const result = (await pexels.execute(
      pexels.inputSchema.parse({ apiKey: 'c', operation: 'download', assetId: '123' }),
      context,
    )) as { output: { file: { artifactId: string } } };

    expect(result.output.file.artifactId).toBe('art-1');

    const [data, options] = (context.saveArtifact as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(data).toBeInstanceOf(Readable);
    expect(options.metadata).toMatchObject({
      attribution: 'Photo by Jane Doe on Pexels',
      author: 'Jane Doe',
      sourceUrl: 'https://www.pexels.com/photo/123/',
    });
  });

  it('counts an Unsplash download after the bytes arrive, not before', async () => {
    // A condition of the API terms, and doing it after the fetch means a
    // failed download is not counted as a use.
    const context = ctx({
      id: 'abc',
      urls: { full: 'https://images.unsplash.com/full' },
      user: { name: 'Grace', links: {} },
      links: { html: 'https://unsplash.com/photos/abc', download_location: 'https://api.unsplash.com/photos/abc/download' },
    });

    const result = (await unsplash.execute(
      unsplash.inputSchema.parse({ apiKey: 'c', operation: 'download', assetId: 'abc' }),
      context,
    )) as { metadata: Record<string, unknown> };

    const urls = (context.http.request as ReturnType<typeof vi.fn>).mock.calls.map(([url]) =>
      String(url),
    );
    expect(urls).toContain('https://api.unsplash.com/photos/abc/download');
    // After the CDN fetch, not before.
    expect(urls.indexOf('https://api.unsplash.com/photos/abc/download')).toBeGreaterThan(
      urls.indexOf('https://images.unsplash.com/full'),
    );
    expect(result.metadata['downloadCounted']).toBe(true);
  });

  it('does not claim a download was counted for a library that does not count', async () => {
    const result = (await pexels.execute(
      pexels.inputSchema.parse({ apiKey: 'c', operation: 'download', assetId: '123' }),
      ctx(PHOTO),
    )) as { metadata: Record<string, unknown> };
    expect(result.metadata['downloadCounted']).toBe(false);
  });

  it('explains an asset that has been removed', async () => {
    const context = ctx(PHOTO, {
      http: {
        request: vi.fn(async (url: string) =>
          url.includes('images.pexels.com')
            ? {
                status: 404,
                statusText: 'Not Found',
                headers: {},
                url,
                redirects: [],
                durationMs: 5,
              }
            : {
                status: 200,
                statusText: 'OK',
                headers: {},
                url,
                redirects: [],
                durationMs: 5,
                body: Buffer.from(JSON.stringify(PHOTO)),
              },
        ),
      },
    });

    const error = await pexels
      .execute(
        pexels.inputSchema.parse({ apiKey: 'c', operation: 'download', assetId: '123' }),
        context,
      )
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as ToolPermanentError).remediation).toMatch(/pick another/);
  });
});
