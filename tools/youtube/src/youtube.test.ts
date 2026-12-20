import { describe, expect, it, vi } from 'vitest';
import {
  ToolPermanentError,
  ToolTransientError,
  resolveToolManifest,
  type ToolContext,
} from '@homelab/tool-sdk';
import { Readable } from 'node:stream';
import { publishedPostSchema } from '@homelab/shared';
import { assertOk, bestThumbnail, parseDuration, QUOTA_COST, toCount } from './client.js';
import { youtubeAnalyticsTool, buildQuery } from './analytics.js';
import { youtubePublishTool } from './publish.js';
import { youtubeStatsTool } from './stats.js';
import { youtubeResearchTool } from './research.js';
import { fitThumbnail, parseReceivedBytes, skip } from './upload.js';
import { youtubeDeleteTool } from './delete.js';

/** Answers each endpoint in turn, so a multi-call operation can be asserted. */
function ctx(responses: unknown[], status = 200): ToolContext {
  let index = 0;
  return {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    http: {
      request: vi.fn(async (url: string) => ({
        status,
        statusText: 'OK',
        headers: {},
        url,
        redirects: [],
        durationMs: 30,
        body: Buffer.from(JSON.stringify(responses[Math.min(index++, responses.length - 1)])),
      })),
    },
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    credentials: {
      get: vi.fn(async (_ref: string, type?: string) =>
        type === 'google-api-key' ? { apiKey: 'AIza_x' } : { accessToken: 'ya29_x' },
      ),
    },
    reportProgress: vi.fn(async () => undefined),
    saveArtifact: vi.fn(),
    readArtifact: vi.fn(),
  } as unknown as ToolContext;
}

const parse = (over: Record<string, unknown> = {}) =>
  youtubeResearchTool.inputSchema.parse({ apiKey: 'cred-key', ...over });

const VIDEO_PAGE = {
  items: [
    {
      id: 'vid1',
      snippet: {
        title: 'Building AI agents',
        description: 'A guide',
        channelId: 'UC123',
        channelTitle: 'Lab',
        publishedAt: '2026-08-01T10:00:00Z',
        thumbnails: { high: { url: 'https://i.ytimg.com/high.jpg' } },
        tags: ['ai', 'agents'],
      },
      statistics: { viewCount: '85000', likeCount: '4200' },
      contentDetails: { duration: 'PT12M30S' },
      status: { privacyStatus: 'private', uploadStatus: 'processed' },
    },
  ],
};

const CHANNEL_PAGE = {
  items: [
    {
      id: 'UC123',
      snippet: { title: 'Lab', description: 'Videos', publishedAt: '2020-01-01T00:00:00Z' },
      statistics: { subscriberCount: '12000', videoCount: '90' },
      contentDetails: { relatedPlaylists: { uploads: 'UU123' } },
    },
  ],
};

describe('helpers', () => {
  it('parses the ISO durations YouTube reports', () => {
    expect(parseDuration('PT12M30S')).toBe(750);
    expect(parseDuration('PT1H2M3S')).toBe(3723);
    expect(parseDuration('P1DT2H')).toBe(93_600);
    expect(parseDuration('nonsense')).toBe(0);
  });

  it('distinguishes a hidden count from zero', () => {
    // A channel that hides its like count is not a channel with no likes, and
    // a model told "0 likes" will confidently say so.
    expect(toCount('4200')).toBe(4200);
    expect(toCount(undefined)).toBeNull();
    expect(toCount('0')).toBe(0);
  });

  it('takes the largest thumbnail on offer', () => {
    expect(
      bestThumbnail({ default: { url: 'small' }, maxres: { url: 'big' } }),
    ).toBe('big');
    expect(bestThumbnail(undefined)).toBe('');
  });
});

describe('quota classification', () => {
  it('records that search and upload have their own daily buckets', () => {
    // The 2026 change: `videos.insert` is 1 unit against a 100-a-day bucket,
    // and `search.list` has its own. Search is now the scarce resource.
    expect(QUOTA_COST['search.list']).toEqual({ units: 1, bucket: 'search' });
    expect(QUOTA_COST['videos.insert']).toEqual({ units: 1, bucket: 'upload' });
    expect(QUOTA_COST['playlistItems.list']).toEqual({ units: 1, bucket: 'general' });
  });

  it('names which bucket ran out, because they fail identically', () => {
    const quota = { error: { message: 'quota', errors: [{ reason: 'quotaExceeded' }] } };

    const search = (() => {
      try {
        assertOk(403, quota, 'search.list');
      } catch (error) {
        return error as ToolPermanentError;
      }
    })()!;
    expect(search.message).toMatch(/100 searches a day/);
    expect(search.remediation).toMatch(/List channel videos/);

    const upload = (() => {
      try {
        assertOk(403, quota, 'videos.insert');
      } catch (error) {
        return error as ToolPermanentError;
      }
    })()!;
    expect(upload.message).toMatch(/100 uploads a day/);
  });

  it('tells an operator to enable the API when that is the problem', () => {
    expect(() =>
      assertOk(403, { error: { errors: [{ reason: 'accessNotConfigured' }], message: 'off' } }),
    ).toThrow(ToolPermanentError);
  });

  it('treats a rate limit as transient and a bad grant as permanent', () => {
    expect(() =>
      assertOk(403, { error: { errors: [{ reason: 'rateLimitExceeded' }] } }),
    ).toThrow(ToolTransientError);
    expect(() => assertOk(401, {})).toThrow(ToolPermanentError);
    expect(() => assertOk(503, {})).toThrow(ToolTransientError);
  });
});

describe('the node', () => {
  it('shows each field only for the operations that use it', () => {
    const schema = JSON.stringify(resolveToolManifest(youtubeResearchTool).inputSchema);
    expect(schema).toContain('"showWhen":{"field":"operation","equals":["getVideo"]}');
  });

  it('prefers the API key, which spends no OAuth grant', async () => {
    const context = ctx([{ items: [] }, VIDEO_PAGE]);
    await youtubeResearchTool.execute(parse({ query: 'ai', account: 'cred-oauth' }), context);
    expect(context.credentials.get).toHaveBeenCalledWith('cred-key', 'google-api-key');

    const [url, options] = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(String(url)).toContain('key=AIza_x');
    expect(options.headers['authorization']).toBeUndefined();
  });

  it('uses the connected account when there is no key', async () => {
    const context = ctx([VIDEO_PAGE]);
    await youtubeResearchTool.execute(
      parse({ apiKey: undefined, account: 'cred-oauth', operation: 'getVideo', videoId: 'v1' }),
      context,
    );
    const [url, options] = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options.headers['authorization']).toBe('Bearer ya29_x');
    expect(String(url)).not.toContain('key=');
  });

  it('refuses to run with no credential at all', async () => {
    const error = await youtubeResearchTool
      .execute(parse({ apiKey: undefined }), ctx([{}]))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
  });

  it('flattens a video to the fields worth reading', async () => {
    const result = (await youtubeResearchTool.execute(
      parse({ operation: 'getVideo', videoId: 'vid1' }),
      ctx([VIDEO_PAGE]),
    )) as { output: { videos: Array<Record<string, unknown>>; count: number } };

    expect(result.output.count).toBe(1);
    expect(result.output.videos[0]).toEqual({
      videoId: 'vid1',
      title: 'Building AI agents',
      description: 'A guide',
      channelId: 'UC123',
      channelTitle: 'Lab',
      publishedAt: '2026-08-01T10:00:00Z',
      thumbnail: 'https://i.ytimg.com/high.jpg',
      url: 'https://www.youtube.com/watch?v=vid1',
      duration: 750,
      viewCount: 85_000,
      likeCount: 4200,
      commentCount: null,
      tags: ['ai', 'agents'],
    });
  });

  it('enriches a search with statistics in one extra call', async () => {
    // A search returns ids and titles but no numbers. One `videos.list` covers
    // the whole page for a single unit from the general pool.
    const context = ctx([{ items: [{ id: { videoId: 'vid1' } }] }, VIDEO_PAGE]);
    const result = (await youtubeResearchTool.execute(parse({ query: 'ai' }), context)) as {
      output: { videos: Array<{ viewCount: number | null }> };
    };

    expect(context.http.request).toHaveBeenCalledTimes(2);
    expect(result.output.videos[0]?.viewCount).toBe(85_000);
  });

  it('lists a channel’s videos through its uploads playlist, not a search', async () => {
    // The whole reason the operation exists: a search would cost one of only a
    // hundred daily searches; this costs units from a pool of ten thousand.
    const context = ctx([
      CHANNEL_PAGE,
      { items: [{ contentDetails: { videoId: 'vid1' } }] },
      VIDEO_PAGE,
    ]);
    const result = (await youtubeResearchTool.execute(
      parse({ operation: 'listChannelVideos', channelId: 'UC123' }),
      context,
    )) as { output: { count: number }; metrics: Record<string, number> };

    const paths = (context.http.request as ReturnType<typeof vi.fn>).mock.calls.map(([url]) =>
      new URL(String(url)).pathname,
    );
    expect(paths).toEqual([
      '/youtube/v3/channels',
      '/youtube/v3/playlistItems',
      '/youtube/v3/videos',
    ]);
    expect(paths).not.toContain('/youtube/v3/search');
    expect(result.metrics['searchCalls']).toBe(0);
    expect(result.output.count).toBe(1);
  });

  it('reports the search quota it spent, since nothing else will', async () => {
    const result = (await youtubeResearchTool.execute(
      parse({ query: 'ai', withStatistics: false }),
      ctx([{ items: [{ id: { videoId: 'v' }, snippet: { title: 'T' } }] }]),
    )) as { metadata: Record<string, unknown>; metrics: Record<string, number> };

    expect(result.metadata['searchQuotaSpent']).toBe(1);
    expect(result.metrics['searchCalls']).toBe(1);
  });

  it('needs a query for a search, and says which field', async () => {
    const error = await youtubeResearchTool
      .execute(parse({ operation: 'searchVideos' }), ctx([{}]))
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/needs "query"/);
  });
});

describe('resumable upload', () => {
  it('reads the resume offset as one past the last byte held', () => {
    // `Range: bytes=0-524287` means 524288 bytes arrived. Off by one here
    // silently corrupts the uploaded file.
    expect(parseReceivedBytes('bytes=0-524287')).toBe(524_288);
    expect(parseReceivedBytes(undefined)).toBe(0);
    expect(parseReceivedBytes('nonsense')).toBeNull();
  });

  it('skips exactly the bytes already sent', async () => {
    const source = Readable.from([Buffer.from('abcde'), Buffer.from('fghij')]);
    const chunks: Buffer[] = [];
    for await (const chunk of source.pipe(skip(7))) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('hij');
  });

  it('skips nothing when the offset is zero', async () => {
    const source = Readable.from([Buffer.from('abc')]);
    const chunks: Buffer[] = [];
    for await (const chunk of source.pipe(skip(0))) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('abc');
  });
});

describe('YouTube Publisher', () => {
  const video = {
    id: 'art-video',
    filename: 'final.mp4',
    mimeType: 'video/mp4',
    bytes: 1024,
    kind: 'VIDEO' as const,
  };

  function publishCtx(over: Record<string, unknown> = {}): ToolContext {
    const request = vi.fn(async (url: string, options: Record<string, unknown>) => {
      if (String(url).includes('uploadType=resumable') && options['method'] === 'POST') {
        return {
          status: 200,
          statusText: 'OK',
          headers: { location: 'https://upload.example/session-1' },
          url,
          redirects: [],
          durationMs: 20,
          body: Buffer.from('{}'),
        };
      }
      if (String(url) === 'https://upload.example/session-1') {
        return {
          status: 201,
          statusText: 'Created',
          headers: {},
          url,
          redirects: [],
          durationMs: 900,
          body: Buffer.from(JSON.stringify({ id: 'vid-new', status: { uploadStatus: 'uploaded' } })),
        };
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        url,
        redirects: [],
        durationMs: 20,
        body: Buffer.from('{}'),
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
      credentials: { get: vi.fn(async () => ({ accessToken: 'ya29_x' })) },
      reportProgress: vi.fn(async () => undefined),
      saveArtifact: vi.fn(),
      readArtifact: vi.fn(async () => ({ ...video, stream: Readable.from([Buffer.alloc(1024)]) })),
      ...over,
    } as unknown as ToolContext;
  }

  const parsePublish = (over: Record<string, unknown> = {}) =>
    youtubePublishTool.inputSchema.parse({
      account: 'cred-1',
      video: { artifactId: 'art-video' },
      title: 'My video',
      ...over,
    });

  it('never auto-retries, because a retried upload is a duplicate public video', () => {
    const manifest = resolveToolManifest(youtubePublishTool);
    expect(manifest.idempotent).toBe(false);
    expect(manifest.retry.attempts).toBe(1);
  });

  it('defaults to private, so an upstream mistake is recoverable', () => {
    // A publishing node that defaults to public turns any earlier bug into
    // something the internet has already seen.
    expect(parsePublish().privacy).toBe('private');
  });

  it('opens a session, then streams the bytes to it', async () => {
    const context = publishCtx();
    const result = (await youtubePublishTool.execute(parsePublish(), context)) as {
      output: { videoId: string; url: string };
    };

    const calls = (context.http.request as ReturnType<typeof vi.fn>).mock.calls;
    expect(String(calls[0]![0])).toContain('uploadType=resumable');
    expect(calls[0]![1].headers['x-upload-content-length']).toBe('1024');
    expect(String(calls[1]![0])).toBe('https://upload.example/session-1');
    expect(calls[1]![1].method).toBe('PUT');

    expect(result.output).toMatchObject({
      videoId: 'vid-new',
      url: 'https://www.youtube.com/watch?v=vid-new',
    });
  });

  it('reports the post in the shape the worker records', async () => {
    const result = (await youtubePublishTool.execute(parsePublish(), publishCtx())) as {
      output: { published: unknown };
    };
    expect(publishedPostSchema.parse(result.output.published)).toMatchObject({
      platform: 'YOUTUBE',
      externalId: 'vid-new',
    });
    expect(resolveToolManifest(youtubePublishTool).social).toEqual({ platform: 'YOUTUBE', role: 'publish' });
  });

  it('never follows a redirect on the session request, which would consume it', async () => {
    const context = publishCtx();
    await youtubePublishTool.execute(parsePublish(), context);
    const [, options] = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options.maxRedirects).toBe(0);
  });

  it('refuses a schedule on a video that is not private', async () => {
    // YouTube ignores `publishAt` unless the video is private, and the result
    // goes public immediately — the opposite of what was asked.
    const error = await youtubePublishTool
      .execute(
        parsePublish({ publishAt: '2026-09-01T10:00:00Z', privacy: 'public' }),
        publishCtx(),
      )
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as ToolPermanentError).remediation).toMatch(/Private/);
  });

  it('reports a failed thumbnail as a warning, not a failed publish', async () => {
    // The irreversible thing has already happened. Turning "the channel is not
    // verified" into a red node would hide a successful publish.
    const context = publishCtx({
      readArtifact: vi.fn(async (id: string) => ({
        ...video,
        ...(id === 'art-thumb'
          ? { id: 'art-thumb', filename: 't.jpg', mimeType: 'image/jpeg', bytes: 100 }
          : {}),
        stream: Readable.from([Buffer.alloc(100)]),
      })),
    });
    (context.http.request as ReturnType<typeof vi.fn>).mockImplementation(
      async (url: string, options: Record<string, unknown>) => {
        if (String(url).includes('thumbnails/set')) {
          return { status: 403, statusText: 'Forbidden', headers: {}, url, redirects: [], durationMs: 10, body: Buffer.from('{}') };
        }
        if (String(url).includes('uploadType=resumable') && options['method'] === 'POST') {
          return { status: 200, statusText: 'OK', headers: { location: 'https://upload.example/session-1' }, url, redirects: [], durationMs: 10, body: Buffer.from('{}') };
        }
        return { status: 201, statusText: 'Created', headers: {}, url, redirects: [], durationMs: 10, body: Buffer.from(JSON.stringify({ id: 'vid-new', status: {} })) };
      },
    );

    const result = (await youtubePublishTool.execute(
      parsePublish({ thumbnail: { artifactId: 'art-thumb' } }),
      context,
    )) as { output: { videoId: string; thumbnailUploaded: boolean }; logs: Array<{ message: string }> };

    expect(result.output.videoId).toBe('vid-new');
    expect(result.output.thumbnailUploaded).toBe(false);
    expect(result.logs[0]?.message).toMatch(/verified channel/i);
  });

  it('discloses synthetic media by default, and sends it in the status', async () => {
    expect(parsePublish().syntheticMedia).toBe(true);
    const context = publishCtx();
    await youtubePublishTool.execute(parsePublish(), context);
    const [, options] = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(JSON.parse(String(options.body)).status.containsSyntheticMedia).toBe(true);
  });

  it('warns when YouTube locked a public upload to private, and reports what it set', async () => {
    // An API project that has not passed Google's compliance audit gets every
    // upload locked private. The insert response echoes the request; only the
    // read-back shows what happened.
    const context = publishCtx();
    const base = (context.http.request as ReturnType<typeof vi.fn>).getMockImplementation()!;
    (context.http.request as ReturnType<typeof vi.fn>).mockImplementation(
      async (url: string, options: Record<string, unknown>) => {
        if (String(url).includes('/videos?') && String(url).includes('part=status')) {
          return {
            status: 200, statusText: 'OK', headers: {}, url, redirects: [], durationMs: 5,
            body: Buffer.from(JSON.stringify({ items: [{ id: 'vid-new', status: { privacyStatus: 'private', uploadStatus: 'processed' } }] })),
          };
        }
        return base(url, options);
      },
    );

    const result = (await youtubePublishTool.execute(parsePublish({ privacy: 'public' }), context)) as {
      output: { effectivePrivacy: string };
      logs: Array<{ level: string; message: string }>;
    };
    expect(result.output.effectivePrivacy).toBe('private');
    expect(result.logs.some((log) => log.level === 'WARN' && /compliance audit/.test(log.message))).toBe(true);
  });

  it('reports no privacy when the read-back has nothing to say', async () => {
    const result = (await youtubePublishTool.execute(parsePublish(), publishCtx())) as {
      output: { effectivePrivacy: string | null };
      logs: Array<{ message: string }>;
    };
    expect(result.output.effectivePrivacy).toBeNull();
    expect(result.logs).toEqual([]);
  });

  it('refuses an unconnected account before uploading anything', async () => {
    const context = publishCtx({ credentials: { get: vi.fn(async () => ({})) } });
    const error = await youtubePublishTool
      .execute(parsePublish(), context)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(context.http.request).not.toHaveBeenCalled();
  });
});

describe('YouTube Analytics', () => {
  const parseAnalytics = (over: Record<string, unknown> = {}) =>
    youtubeAnalyticsTool.inputSchema.parse({
      account: 'cred-1',
      startDate: '2026-08-01',
      endDate: '2026-08-28',
      ...over,
    });

  it('defaults to the connected channel, the only form that works for everyone', () => {
    // An explicit channel id only works for a content-owner account.
    expect(buildQuery(parseAnalytics()).ids).toBe('channel==MINE');
    expect(buildQuery(parseAnalytics({ channelId: 'UC1' })).ids).toBe('channel==UC1');
  });

  it('turns a named operation into metrics and dimensions', () => {
    expect(buildQuery(parseAnalytics({ operation: 'trafficSources' })).dimensions).toBe(
      'insightTrafficSourceType',
    );
    expect(buildQuery(parseAnalytics({ operation: 'audienceGeography' })).sort).toBe('-views');
    expect(buildQuery(parseAnalytics({ operation: 'videoPerformance' })).metrics).toContain(
      'estimatedMinutesWatched',
    );
  });

  it('sends dates as YYYY-MM-DD, which is all the API accepts', () => {
    const query = buildQuery(parseAnalytics({ startDate: '2026-08-01T12:30:00Z' }));
    expect(query.startDate).toBe('2026-08-01');
  });

  it('joins a video filter with a custom one using the API’s own separator', () => {
    const query = buildQuery(
      parseAnalytics({
        operation: 'custom',
        metrics: 'views',
        videoId: 'vid1',
        filters: 'country==US',
      }),
    );
    expect(query.filters).toBe('video==vid1;country==US');
  });

  it('insists a custom report names a metric', () => {
    expect(() => buildQuery(parseAnalytics({ operation: 'custom' }))).toThrow(ToolPermanentError);
  });

  it('flattens a single undimensioned row into totals', async () => {
    // Every workflow asking "how many views" wants `totals.views`, not
    // `rows.0.views`.
    const result = (await youtubeAnalyticsTool.execute(
      parseAnalytics({ videoId: 'vid1' }),
      ctx([
        {
          columnHeaders: [{ name: 'views' }, { name: 'likes' }],
          rows: [[85_000, 4200]],
        },
      ]),
    )) as { output: { totals: Record<string, number> | null; rows: unknown[] } };

    expect(result.output.totals).toEqual({ views: 85_000, likes: 4200 });
    expect(result.output.rows).toHaveLength(1);
  });

  it('leaves totals null when the report has dimensions', async () => {
    const result = (await youtubeAnalyticsTool.execute(
      parseAnalytics({ operation: 'trafficSources' }),
      ctx([
        {
          columnHeaders: [{ name: 'insightTrafficSourceType' }, { name: 'views' }],
          rows: [['YT_SEARCH', 500]],
        },
      ]),
    )) as { output: { totals: unknown; rows: Array<Record<string, unknown>> } };

    expect(result.output.totals).toBeNull();
    expect(result.output.rows[0]).toEqual({ insightTrafficSourceType: 'YT_SEARCH', views: 500 });
  });

  it('asks for the monetary metrics, and rides views along for RPM', () => {
    const query = buildQuery(parseAnalytics({ operation: 'revenue' }));
    expect(query.metrics).toContain('estimatedRevenue');
    expect(query.metrics).toContain('views');
    // There is no `rpm` metric; `cpm` counts impressions, not views.
    expect(query.metrics).not.toContain('rpm');
  });

  it('derives RPM from revenue and views', async () => {
    const result = (await youtubeAnalyticsTool.execute(
      parseAnalytics({ operation: 'revenue' }),
      ctx([{ columnHeaders: [{ name: 'views' }, { name: 'estimatedRevenue' }], rows: [[100_000, 421.5]] }]),
    )) as { output: { monetized: boolean | null; rpm: number | null } };

    expect(result.output.monetized).toBe(true);
    expect(result.output.rpm).toBeCloseTo(4.22, 2);
  });

  it('reports a channel outside the Partner Program as not monetised, rather than failing', async () => {
    // YouTube refuses monetary metrics with a 403 for a non-YPP channel, so
    // the refusal is the reading. Failing here would cost an episode over a
    // channel that simply does not earn yet.
    const refused = ctx([{ error: { message: 'Forbidden', errors: [{ reason: 'forbidden' }] } }], 403);
    const result = (await youtubeAnalyticsTool.execute(parseAnalytics({ operation: 'revenue' }), refused)) as {
      output: { monetized: boolean | null; rpm: number | null; rows: unknown[] };
    };

    expect(result.output.monetized).toBe(false);
    expect(result.output.rpm).toBeNull();
    expect(result.output.rows).toEqual([]);
  });

  it('tells a missing revenue scope apart from a channel that does not earn', async () => {
    // Both answer 403. Reporting this one as "not monetised" would quietly
    // zero a channel that earns.
    const noScope = ctx(
      [{ error: { message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'forbidden' }] } }],
      403,
    );
    await expect(
      youtubeAnalyticsTool.execute(parseAnalytics({ operation: 'revenue' }), noScope),
    ).rejects.toThrow(/Connect|revenue scope|before earnings/i);
  });

  it('reads a 401 on an Earnings report as the missing scope — what nova actually answered', async () => {
    // The analytics host rejects the token outright, before YPP, when the
    // grant lacks the monetary scope. Both live channels did this on deploy.
    const rejected = ctx([{ error: { message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } }], 401);
    await expect(
      youtubeAnalyticsTool.execute(parseAnalytics({ operation: 'revenue' }), rejected),
    ).rejects.toThrow(/Connect|revenue scope|before earnings/i);
  });

  it('leaves monetized null for every operation that did not ask', async () => {
    const result = (await youtubeAnalyticsTool.execute(
      parseAnalytics({ operation: 'channelPerformance' }),
      ctx([{ columnHeaders: [{ name: 'views' }], rows: [[10]] }]),
    )) as { output: { monetized: boolean | null; rpm: number | null } };

    expect(result.output.monetized).toBeNull();
    expect(result.output.rpm).toBeNull();
  });

  it('does not read a 403 on a non-revenue report as a monetisation answer', async () => {
    const refused = ctx([{ error: { message: 'Forbidden', errors: [{ reason: 'forbidden' }] } }], 403);
    await expect(
      youtubeAnalyticsTool.execute(parseAnalytics({ operation: 'channelPerformance' }), refused),
    ).rejects.toThrow(ToolPermanentError);
  });

  it('queries the analytics host, which has its own quota', async () => {
    const context = ctx([{ columnHeaders: [], rows: [] }]);
    await youtubeAnalyticsTool.execute(parseAnalytics(), context);
    expect(String((context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]![0])).toContain(
      'youtubeanalytics.googleapis.com',
    );
  });
});

describe('youtube.delete', () => {
  it('deletes the video, and calls a 404 already gone', async () => {
    const done = ctx([{}], 204);
    const deleted = (await youtubeDeleteTool.execute(youtubeDeleteTool.inputSchema.parse({ account: 'cred', videoId: 'vid1' }), done)) as { output: { deleted: Record<string, unknown> } };
    expect(deleted.output.deleted).toEqual({ platform: 'YOUTUBE', externalId: 'vid1', alreadyGone: false });
    const call = (done.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(String(call[0])).toContain('/videos?id=vid1');
    expect((call[1] as { method: string }).method).toBe('DELETE');

    const gone = ctx([{ error: { message: 'Video not found', errors: [{ reason: 'videoNotFound' }] } }], 404);
    const again = (await youtubeDeleteTool.execute(youtubeDeleteTool.inputSchema.parse({ account: 'cred', videoId: 'vid1' }), gone)) as { output: { deleted: { alreadyGone: boolean } } };
    expect(again.output.deleted.alreadyGone).toBe(true);
  });
});

describe('youtube.stats', () => {
  it('reads recent uploads through the uploads playlist — never search — and joins Analytics watch time', async () => {
    const context = ctx([
      CHANNEL_PAGE,
      { items: [{ contentDetails: { videoId: 'vid1' } }] },
      VIDEO_PAGE,
      {
        columnHeaders: [
          { name: 'video' },
          { name: 'estimatedMinutesWatched' },
          { name: 'averageViewDuration' },
          { name: 'shares' },
          { name: 'subscribersGained' },
        ],
        rows: [['vid1', 120, 42, 9, 3]],
      },
    ]);
    const result = (await youtubeStatsTool.execute(
      youtubeStatsTool.inputSchema.parse({ account: 'cred' }),
      context,
    )) as { output: { posts: Array<Record<string, unknown>>; summary: string } };

    const urls = (context.http.request as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes('/search'))).toBe(false);
    expect(result.output.posts[0]).toMatchObject({
      externalId: 'vid1',
      views: 85000,
      likes: 4200,
      watchTimeSeconds: 7200,
      avgViewSeconds: 42,
      shares: 9,
      followersGained: 3,
      saves: null,
    });
    expect(result.output.summary).toContain('Building AI agents');
    expect((result.output as { account: { followers: number } }).account.followers).toBe(12000);
  });

  it('keeps views when Analytics is unavailable, leaving watch time null', async () => {
    const context = ctx([CHANNEL_PAGE, VIDEO_PAGE, { error: { message: 'Analytics API not enabled', errors: [{ reason: 'accessNotConfigured' }] } }]);
    const result = (await youtubeStatsTool.execute(
      youtubeStatsTool.inputSchema.parse({ account: 'cred', operation: 'posts', videoIds: ['vid1'] }),
      context,
    )) as { output: { posts: Array<Record<string, unknown>> } };
    expect(result.output.posts[0]).toMatchObject({ views: 85000, watchTimeSeconds: null });
  });

  it('reports the privacy YouTube shows, so a locked upload can be recorded as such', async () => {
    const context = ctx([CHANNEL_PAGE, VIDEO_PAGE, {}]);
    const result = (await youtubeStatsTool.execute(
      youtubeStatsTool.inputSchema.parse({ account: 'cred', operation: 'posts', videoIds: ['vid1'] }),
      context,
    )) as { output: { posts: Array<{ extra: Record<string, unknown> }> } };
    const urls = (context.http.request as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes('/videos?') && url.includes('status'))).toBe(true);
    expect(result.output.posts[0]!.extra['privacyStatus']).toBe('private');
  });

  it('reports a video YouTube no longer returns as removed, not by leaving it out', async () => {
    // A deleted video is simply absent from `videos.list` — a 200, no error.
    const context = ctx([CHANNEL_PAGE, VIDEO_PAGE, {}]);
    const result = (await youtubeStatsTool.execute(
      youtubeStatsTool.inputSchema.parse({ account: 'cred', operation: 'posts', videoIds: ['vid1', 'deleted1'] }),
      context,
    )) as { output: { posts: Array<{ externalId: string; views: number | null; extra: Record<string, unknown> }> } };
    const gone = result.output.posts.find((post) => post.externalId === 'deleted1');
    expect(gone).toMatchObject({ views: null, extra: { status: 'REMOVED' } });
    expect(result.output.posts.find((post) => post.externalId === 'vid1')?.views).toBe(85000);
  });
});

describe('fitThumbnail', () => {
  it('brings a 3 MB-class picture under 2 MB as a JPEG no larger than 1280', async () => {
    const { default: sharp } = await import('sharp');
    const { randomBytes } = await import('node:crypto');
    const noise = randomBytes(1400 * 1400 * 3);
    const big = await sharp(noise, { raw: { width: 1400, height: 1400, channels: 3 } }).png().toBuffer();
    expect(big.length).toBeGreaterThan(2 * 1024 * 1024);

    const fitted = await fitThumbnail(big);
    expect(fitted.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    const meta = await sharp(fitted).metadata();
    expect(meta.format).toBe('jpeg');
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(1280);
  }, 30_000);
});
