import { describe, expect, it, vi } from 'vitest';
import { errorCodeOf, FailureCode, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { facebookSuiteDeleteTool, facebookSuiteProfileTool, frac, settle, tableRows, youtubeStudioDeleteTool, youtubeStudioEditTool } from './social.js';

/**
 * An id lands in a gateway path (`/v1/videos/{id}`) on a request that carries
 * the gateway's API key, so one shaped like a path must never be accepted.
 */
describe('ids that reach a gateway path', () => {
  it('refuses a traversal-shaped video or post id at the schema', () => {
    for (const videoId of ['../admin/x', '../../admin', 'abc/def/ghi', 'short']) {
      expect(youtubeStudioDeleteTool.inputSchema.safeParse({ account: 'c', videoId }).success).toBe(false);
      expect(youtubeStudioEditTool.inputSchema.safeParse({ account: 'c', videoId }).success).toBe(false);
    }
    expect(facebookSuiteDeleteTool.inputSchema.safeParse({ account: 'c', postId: '../admin/sessions' }).success).toBe(false);
  });

  it('accepts the real shapes', () => {
    expect(youtubeStudioDeleteTool.inputSchema.safeParse({ account: 'c', videoId: 'demoVid0001' }).success).toBe(true);
    expect(facebookSuiteDeleteTool.inputSchema.safeParse({ account: 'c', postId: '2543363452850953' }).success).toBe(true);
  });
});

describe('frac', () => {
  it('rescales a Studio percentage (0–100, per the captured fixtures) to a fraction (0–1)', () => {
    expect(frac(53.04)).toBeCloseTo(0.5304);
    expect(frac(1.44)).toBeCloseTo(0.0144);
    expect(frac(60)).toBeCloseTo(0.6);
    expect(frac(0)).toBe(0);
  });

  it('is null when Studio did not report it', () => {
    expect(frac(null)).toBeNull();
    expect(frac(undefined)).toBeNull();
  });
});

describe('tableRows', () => {
  const analytics = {
    tables: [
      { source: 'analytics/BY_HOUR_OF_WEEK', dimensions: ['HOUR_OF_WEEK'], metrics: ['EXTERNAL_VIEWS'], rows: [{ HOUR_OF_WEEK: 3, EXTERNAL_VIEWS: 40 }, { HOUR_OF_WEEK: 19, EXTERNAL_VIEWS: 900 }] },
      { source: 'analytics/BY_TRAFFIC_SOURCE', dimensions: ['TRAFFIC_SOURCE_TYPE'], metrics: ['EXTERNAL_VIEWS'], rows: [{ TRAFFIC_SOURCE_TYPE: 'SHORTS', EXTERNAL_VIEWS: 800 }] },
    ],
  };

  it('reads the rows of the named breakdown table, by its dimension and metric', () => {
    expect(tableRows(analytics, 'analytics/BY_HOUR_OF_WEEK', 'HOUR_OF_WEEK', 'EXTERNAL_VIEWS')).toEqual([
      { dimension: 3, value: 40 },
      { dimension: 19, value: 900 },
    ]);
    expect(tableRows(analytics, 'analytics/BY_TRAFFIC_SOURCE', 'TRAFFIC_SOURCE_TYPE', 'EXTERNAL_VIEWS')).toEqual([{ dimension: 'SHORTS', value: 800 }]);
  });

  it('returns empty for a table Studio did not send, or no analytics at all', () => {
    expect(tableRows(analytics, 'analytics/BY_COUNTRY', 'COUNTRY', 'EXTERNAL_VIEWS')).toEqual([]);
    expect(tableRows(null, 'analytics/BY_HOUR_OF_WEEK', 'HOUR_OF_WEEK', 'EXTERNAL_VIEWS')).toEqual([]);
  });
});

describe('settle', () => {
  it('parks a post whose gateway job was lost to a restart, rather than spending its attempt', async () => {
    const save = vi.fn(async () => undefined);
    const ctx = {
      jobId: 'job-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      signal: new AbortController().signal,
      checkpoint: { load: vi.fn(async () => ({})), save },
      reportProgress: vi.fn(async () => undefined),
      http: {
        request: vi.fn(async (url: string) => ({
          status: 404,
          statusText: 'Not Found',
          headers: { 'content-type': 'application/json' },
          url,
          redirects: [],
          durationMs: 5,
          body: Buffer.from(JSON.stringify({ detail: 'No job gw-1; the gateway may have restarted.' })),
        })),
      },
    } as unknown as ToolContext;
    const gateway = { baseUrl: 'http://gateway:8000', apiKey: 'k' };
    const error = await settle(ctx, gateway, 'facebook', 'gw-1', 'Business Suite Reel', 60_000).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ToolTransientError);
    expect(errorCodeOf(error)).toBe(FailureCode.UPSTREAM_DOWN);
    expect(save).toHaveBeenCalledWith({});
  });
});

describe("a Facebook Page's profile", () => {
  it('takes a bio Facebook would accept, and no more', () => {
    expect(facebookSuiteProfileTool.inputSchema.safeParse({ account: 'c', bio: 'x'.repeat(255) }).success).toBe(true);
    expect(facebookSuiteProfileTool.inputSchema.safeParse({ account: 'c', bio: 'x'.repeat(256) }).success).toBe(false);
  });

  it('refuses a change with nothing in it, before reaching the gateway', async () => {
    const ctx = { credentials: { get: vi.fn() } } as unknown as ToolContext;
    await expect(facebookSuiteProfileTool.execute({ account: 'c' } as never, ctx)).rejects.toThrow(/Nothing to change/);
    expect((ctx.credentials.get as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});
