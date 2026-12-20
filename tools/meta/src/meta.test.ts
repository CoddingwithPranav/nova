import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { publishedPostSchema } from '@homelab/shared';
import { resolveToolManifest, ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { classifyMetaError, MetaAppRestrictedError, MetaObjectGoneError } from './graph.js';
import { facebookDeleteTool } from './facebook-delete.js';
import { facebookPublishTool } from './facebook-publish.js';
import { facebookStatsTool, isPagePost, toStats as facebookToStats } from './facebook-stats.js';
import { facebookPostTool, scheduleOf } from './facebook-post.js';
import { instagramPublishTool } from './instagram-publish.js';
import { insightTotals, instagramStatsTool, toStats as instagramToStats } from './instagram-stats.js';
import { skipBytes } from './skip.js';

type Route = [match: (url: string, method: string) => boolean, body: unknown, status?: number];

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** A context whose HTTP answers by route, in order of declaration. */
function context(
  routes: Route[],
  options: { checkpoint?: Record<string, unknown> | null; values?: Record<string, string>; share?: null } = {},
) {
  const calls: Call[] = [];
  const saved: Record<string, unknown>[] = [];
  const request = vi.fn(async (url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url, method, headers: init.headers ?? {}, body: init.body });
    const route = routes.find(([match]) => match(url, method));
    return {
      status: route?.[2] ?? 200,
      statusText: 'OK',
      headers: {},
      url,
      redirects: [],
      durationMs: 5,
      body: Buffer.from(JSON.stringify(route?.[1] ?? {})),
    };
  });
  const ctx = {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    http: { request },
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    assignedCredentialId: null,
    checkpoint: {
      previous: options.checkpoint ?? null,
      save: vi.fn(async (state: Record<string, unknown>) => {
        saved.push(state);
      }),
      clear: vi.fn(async () => undefined),
    },
    credentials: {
      get: vi.fn(async () => options.values ?? { accessToken: 'IGAA_token', accountId: '17841400' }),
    },
    reportProgress: vi.fn(async () => undefined),
    saveArtifact: vi.fn(),
    readArtifact: vi.fn(async () => ({
      id: 'art_1',
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      bytes: 11,
      kind: 'VIDEO',
      stream: Readable.from([Buffer.from('hello world')]),
    })),
    shareArtifact: vi.fn(async (id: string) =>
      options.share === null ? null : `https://lab.example/api/artifacts/${id}/shared?exp=1&sig=s`,
    ),
  } as unknown as ToolContext;
  return { ctx, calls, saved };
}

const has = (fragment: string, method?: string) => (url: string, m: string) =>
  url.includes(fragment) && (!method || m === method);

describe('instagram.publish', () => {
  const input = () =>
    instagramPublishTool.inputSchema.parse({ account: 'cred_ig', video: 'art_1', caption: 'Cat sketch\n#funny #shorts' });

  const HAPPY: Route[] = [
    [has('/17841400/media_publish', 'POST'), { id: 'media_9' }],
    [has('/17841400/media', 'POST'), { id: 'container_1' }],
    [has('/container_1'), { status_code: 'FINISHED' }],
    [has('/media_9'), { permalink: 'https://www.instagram.com/reel/abc/', timestamp: '2026-09-12T10:00:00+0000' }],
  ];

  it('creates the Reel from a shared link, waits, then publishes', async () => {
    // Instagram Login has no upload: `upload_type=resumable` is Facebook
    // Login only, and graph.instagram.com answered "The parameter video_url
    // is required" to it. So the video is a signed link the lab serves.
    const { ctx, calls, saved } = context(HAPPY);
    const result = (await instagramPublishTool.execute(input(), ctx)) as { output: Record<string, unknown> };

    const create = calls.find((call) => call.url.includes('/17841400/media') && !call.url.includes('publish'))!;
    const form = new URLSearchParams(String(create.body));
    expect(form.get('media_type')).toBe('REELS');
    expect(form.get('video_url')).toBe('https://lab.example/api/artifacts/art_1/shared?exp=1&sig=s');
    expect(form.get('upload_type')).toBeNull();
    expect(calls.some((call) => call.url.includes('rupload'))).toBe(false);

    // The container is saved before the wait, the media id before anything else.
    expect(saved[0]).toEqual({ containerId: 'container_1' });
    expect(saved.at(-1)).toMatchObject({ mediaId: 'media_9' });

    expect(publishedPostSchema.parse(result.output['published'])).toMatchObject({
      platform: 'INSTAGRAM',
      externalId: 'media_9',
      url: 'https://www.instagram.com/reel/abc/',
      title: 'Cat sketch',
      kind: 'REEL',
    });
  });

  it('never publishes twice: a saved media id ends the node at once', async () => {
    const { ctx, calls } = context(HAPPY, { checkpoint: { containerId: 'container_1', uploaded: true, mediaId: 'media_9' } });
    await instagramPublishTool.execute(input(), ctx);
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('refuses to start over when the container was already published', async () => {
    const { ctx, calls } = context([[has('/container_1'), { status_code: 'PUBLISHED' }]], {
      checkpoint: { containerId: 'container_1', uploaded: true },
    });
    await expect(instagramPublishTool.execute(input(), ctx)).rejects.toBeInstanceOf(ToolPermanentError);
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('resumes with the container it already has rather than creating another', async () => {
    const { ctx, calls } = context(HAPPY, { checkpoint: { containerId: 'container_1' } });
    await instagramPublishTool.execute(input(), ctx);
    expect(calls.filter((call) => call.url.includes('/media') && call.method === 'POST' && !call.url.includes('publish'))).toHaveLength(0);
  });

  it('fails clearly when the lab has no public address for Instagram to fetch from', async () => {
    const { ctx, calls } = context(HAPPY, { share: null });
    await expect(instagramPublishTool.execute(input(), ctx)).rejects.toMatchObject({
      name: 'ToolPermanentError',
      message: expect.stringContaining('no public address'),
      remediation: expect.stringContaining('API_PUBLIC_URL'),
    });
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('reports a video Instagram could not process as permanent', async () => {
    const { ctx } = context([
      [has('/17841400/media', 'POST'), { id: 'container_1' }],
      [has('/container_1'), { status_code: 'ERROR', status: 'Error: unsupported aspect ratio' }],
    ]);
    await expect(instagramPublishTool.execute(input(), ctx)).rejects.toThrow(/unsupported aspect ratio/);
  });

  it('declares itself a non-retried, non-idempotent publisher', () => {
    const manifest = resolveToolManifest(instagramPublishTool);
    expect(manifest.idempotent).toBe(false);
    expect(manifest.social).toEqual({ platform: 'INSTAGRAM', role: 'publish' });
  });
});

describe('facebook.publish', () => {
  const values = { accessToken: 'user', pageTokens: JSON.stringify({ '111': 'page-token' }) };
  const input = () =>
    facebookPublishTool.inputSchema.parse({ account: 'cred_fb', page: '111', video: 'art_1', description: 'Cat sketch #funny' });

  it('starts, uploads with the Page token, finishes, and waits for ready', async () => {
    const { ctx, calls } = context(
      [
        [has('/111/video_reels', 'POST'), { video_id: 'vid_5', success: true }],
        [has('rupload.facebook.com/video-upload/'), { success: true }],
        [has('/vid_5'), { status: { video_status: 'ready' }, permalink_url: '/reel/vid_5' }],
      ],
      { values },
    );
    const result = (await facebookPublishTool.execute(input(), ctx)) as { output: Record<string, unknown> };

    const phases = calls
      .filter((call) => call.url.includes('/111/video_reels'))
      .map((call) => new URLSearchParams(String(call.body)).get('upload_phase'));
    expect(phases).toEqual(['start', 'finish']);
    expect(calls.find((call) => call.url.includes('rupload'))?.headers['authorization']).toBe('OAuth page-token');
    expect(calls.every((call) => !call.url.includes('rupload') ? call.url.includes('access_token=page-token') : true)).toBe(true);
    expect(result.output['url']).toBe('https://www.facebook.com/reel/vid_5');
  });

  it('refuses a Page the connection has no token for, naming the fix', async () => {
    const { ctx } = context([], { values: { pageTokens: '{}' } });
    await expect(facebookPublishTool.execute(input(), ctx)).rejects.toThrow(/no access to Page 111/);
  });
});

describe('Meta errors', () => {
  it('sends an expired token to a person, a rate limit to the scheduler', () => {
    expect(classifyMetaError(400, { code: 190 }, 'x')).toBeInstanceOf(ToolPermanentError);
    expect(classifyMetaError(400, { code: 4 }, 'x')).toBeInstanceOf(ToolTransientError);
    expect(classifyMetaError(400, { code: 100, is_transient: true }, 'x')).toBeInstanceOf(ToolTransientError);
    expect(classifyMetaError(500, {}, 'x')).toBeInstanceOf(ToolTransientError);
  });

  it('reads "API access blocked" as the app being restricted, not a missing scope', () => {
    // Meta sends it as code 200 — the same code a missing permission gets —
    // and the lab told the operator to reconnect for a day. Reconnecting
    // does nothing; an app administrator has to answer the Required Actions.
    const error = classifyMetaError(400, { code: 200, message: 'API access blocked.' }, 'Reading post 1');
    expect(error).toBeInstanceOf(MetaAppRestrictedError);
    expect((error as ToolPermanentError).remediation).toMatch(/Required actions/);
  });

  it('reads code 100 / subcode 33 as the post being gone', () => {
    const error = classifyMetaError(400, { code: 100, error_subcode: 33, message: 'Unsupported get request.' }, 'Reading video 1');
    expect(error).toBeInstanceOf(MetaObjectGoneError);
  });

  it('names a refused video as the file, not the account', () => {
    const error = classifyMetaError(400, { code: 352, error_subcode: 2207026, message: 'bad' }, 'Publishing');
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as ToolPermanentError).remediation).toMatch(/9:16/);
  });
});

describe('stats', () => {
  it('reads Instagram insights, and turns milliseconds of watch time into seconds', () => {
    const insights = insightTotals({
      data: [
        { name: 'views', total_value: { value: 1500 } },
        { name: 'reach', values: [{ value: 1200 }] },
        { name: 'saved', values: [{ value: 30 }] },
        { name: 'ig_reels_avg_watch_time', values: [{ value: 7400 }] },
      ],
    });
    const stats = instagramToStats(
      { id: 'm1', caption: 'Hello\n#tag', like_count: 90, comments_count: 4, timestamp: '2026-09-10T00:00:00+0000' },
      insights,
    );
    expect(stats).toMatchObject({ views: 1500, reach: 1200, saves: 30, likes: 90, comments: 4, avgViewSeconds: 7.4, title: 'Hello' });
    expect(stats.shares).toBeNull();
  });

  it('falls back to a safe metric list when Instagram refuses a retired one', async () => {
    const { ctx, calls } = context([
      [(url) => url.includes('/insights') && url.includes('ig_reels_avg_watch_time'), { error: { code: 100, message: 'metric retired' } }, 400],
      [has('/insights'), { data: [{ name: 'views', values: [{ value: 10 }] }] }],
      [has('/media'), { data: [{ id: 'm1', media_product_type: 'REELS', like_count: 1 }] }],
    ]);
    const result = (await instagramStatsTool.execute(
      instagramStatsTool.inputSchema.parse({ account: 'cred_ig' }),
      ctx,
    )) as { output: { posts: Array<{ views: number | null }> } };
    expect(result.output.posts[0]?.views).toBe(10);
    expect(calls.filter((call) => call.url.includes('/insights'))).toHaveLength(2);
  });

  it('records a removed or blocked Instagram post instead of failing the refresh', async () => {
    const { ctx } = context([
      [has('/m-gone'), { error: { code: 100, error_subcode: 33, message: 'Unsupported get request.' } }, 400],
      [has('/m-blocked'), { error: { code: 200, message: 'API access blocked.' } }, 400],
      [has('/insights'), { data: [{ name: 'views', values: [{ value: 10 }] }] }],
      [has('/m-live'), { id: 'm-live', media_product_type: 'REELS', like_count: 1 }],
    ]);
    const result = (await instagramStatsTool.execute(
      instagramStatsTool.inputSchema.parse({ account: 'cred_ig', operation: 'posts', videoIds: ['m-gone', 'm-blocked', 'm-live'] }),
      ctx,
    )) as { output: { posts: Array<{ externalId: string; views: number | null; extra: Record<string, unknown> }> } };
    const byId = Object.fromEntries(result.output.posts.map((post) => [post.externalId, post]));
    expect(byId['m-gone']?.extra['status']).toBe('REMOVED');
    expect(byId['m-blocked']?.extra['status']).toBe('BLOCKED');
    expect(byId['m-live']?.views).toBe(10);
    expect(ctx.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('records every post as blocked when the app is restricted, rather than failing and recording nothing', async () => {
    // A failed stats job writes no rows, so the posts stayed LIVE and the job
    // went red every hour. Completed, each post says why and backs off.
    const { ctx } = context([[has('/m-'), { error: { code: 200, message: 'API access blocked.' } }, 400]]);
    const result = (await instagramStatsTool.execute(
      instagramStatsTool.inputSchema.parse({ account: 'cred_ig', operation: 'posts', videoIds: ['m-1', 'm-2'] }),
      ctx,
    )) as { output: { posts: Array<{ extra: Record<string, unknown> }> } };
    expect(result.output.posts.map((post) => post.extra['status'])).toEqual(['BLOCKED', 'BLOCKED']);
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Required actions/));
  });

  it("reads Facebook's wording of the same restriction as the restriction", async () => {
    expect(
      classifyMetaError(400, { code: 200, message: 'Cannot call API for app 123 on behalf of user 456' }, 'Reading video 1'),
    ).toBeInstanceOf(MetaAppRestrictedError);
    const { ctx } = context(
      [[has('/v-'), { error: { code: 200, message: 'Cannot call API for app 123 on behalf of user 456' } }, 400]],
      { values: { pageTokens: JSON.stringify({ p1: 'PAGE_token' }) } },
    );
    const result = (await facebookStatsTool.execute(
      facebookStatsTool.inputSchema.parse({ account: 'cred_fb', operation: 'posts', videoIds: ['v-1'] }),
      ctx,
    )) as { output: { posts: Array<{ extra: Record<string, unknown> }> } };
    expect(result.output.posts[0]?.extra['status']).toBe('BLOCKED');
  });

  it('records a Facebook Reel the Page can no longer see as removed', async () => {
    const { ctx } = context(
      [
        [has('/v-gone'), { error: { code: 100, error_subcode: 33, message: 'Unsupported get request.' } }, 400],
        [has('/video_insights'), { data: [{ name: 'blue_reels_play_count', values: [{ value: 7 }] }] }],
        [has('/v-live'), { id: 'v-live', created_time: '2026-09-01T00:00:00+0000' }],
      ],
      { values: { pageTokens: JSON.stringify({ p1: 'PAGE_token' }) } },
    );
    const result = (await facebookStatsTool.execute(
      facebookStatsTool.inputSchema.parse({ account: 'cred_fb', operation: 'posts', videoIds: ['v-gone', 'v-live'] }),
      ctx,
    )) as { output: { posts: Array<{ externalId: string; views: number | null; extra: Record<string, unknown> }> } };
    const byId = Object.fromEntries(result.output.posts.map((post) => [post.externalId, post]));
    expect(byId['v-gone']?.extra['status']).toBe('REMOVED');
    expect(byId['v-live']?.views).toBe(7);
  });

  it('says once when Facebook insights are refused, rather than reporting zero forever', async () => {
    const { ctx } = context(
      [
        [has('/video_insights'), { error: { code: 10, message: 'requires read_insights' } }, 400],
        [has('/v-live'), { id: 'v-live', created_time: '2026-09-01T00:00:00+0000' }],
      ],
      { values: { pageTokens: JSON.stringify({ p1: 'PAGE_token' }) } },
    );
    await facebookStatsTool.execute(
      facebookStatsTool.inputSchema.parse({ account: 'cred_fb', operation: 'posts', videoIds: ['v-live'] }),
      ctx,
    );
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Insights unavailable for v-live/));
  });

  it('keeps Facebook reach null — Meta retired it — and counts reactions', () => {
    const stats = facebookToStats(
      { id: 'v1', description: 'Clip', likes: { summary: { total_count: 12 } }, comments: { summary: { total_count: 3 } } },
      new Map([['blue_reels_play_count', 400], ['post_video_avg_time_watched', 5200]]),
    );
    expect(stats).toMatchObject({ views: 400, likes: 12, comments: 3, reach: null, avgViewSeconds: 5.2 });
  });
});

describe('skipBytes', () => {
  it('drops exactly the bytes already uploaded, across chunk boundaries', async () => {
    const out: Buffer[] = [];
    for await (const chunk of Readable.from([Buffer.from('abc'), Buffer.from('defg')]).pipe(skipBytes(4))) {
      out.push(chunk as Buffer);
    }
    expect(Buffer.concat(out).toString()).toBe('efg');
  });
});

describe('facebook.post', () => {
  const values = { pageTokens: JSON.stringify({ p1: 'PAGE_token' }) };
  const input = (over: Record<string, unknown> = {}) =>
    facebookPostTool.inputSchema.parse({ account: 'cred_fb', page: 'p1', message: 'Hello Page #moon', ...over });

  it('posts words to the feed, with the Page token, and records a POST', async () => {
    const { ctx, calls } = context(
      [
        [has('/p1/feed', 'POST'), { id: 'p1_900' }],
        [has('/p1_900'), { permalink_url: 'https://www.facebook.com/p1/posts/900' }],
      ],
      { values },
    );
    const result = (await facebookPostTool.execute(input({ link: 'https://example.com/a' }), ctx)) as {
      output: { postId: string; url: string; published: unknown };
    };
    const form = new URLSearchParams(String(calls[0]!.body));
    expect(calls[0]!.url).toContain('access_token=PAGE_token');
    expect(form.get('message')).toBe('Hello Page #moon');
    expect(form.get('link')).toBe('https://example.com/a');
    expect(form.get('published')).toBe('true');
    expect(result.output).toMatchObject({ postId: 'p1_900', url: 'https://www.facebook.com/p1/posts/900' });
    expect(publishedPostSchema.parse(result.output.published)).toMatchObject({ kind: 'POST', externalId: 'p1_900', title: 'Hello Page' });
  });

  it('posts one photo as a photo post, fetched from a signed link, and keeps the post id', async () => {
    const { ctx, calls } = context([[has('/p1/photos', 'POST'), { id: 'ph1', post_id: 'p1_901' }]], { values });
    const result = (await facebookPostTool.execute(input({ photos: [{ artifactId: 'art_img' }] }), ctx)) as { output: { postId: string } };
    const form = new URLSearchParams(String(calls[0]!.body));
    expect(form.get('url')).toBe('https://lab.example/api/artifacts/art_img/shared?exp=1&sig=s');
    expect(form.get('caption')).toBe('Hello Page #moon');
    expect(result.output.postId).toBe('p1_901');
  });

  it('uploads several photos unpublished, then attaches them to one post', async () => {
    let photo = 0;
    const { ctx, calls, saved } = context(
      [
        [has('/p1/photos', 'POST'), { get id() { photo += 1; return `ph${photo}`; } }],
        [has('/p1/feed', 'POST'), { id: 'p1_902' }],
      ],
      { values },
    );
    await facebookPostTool.execute(input({ photos: [{ artifactId: 'a' }, { artifactId: 'b' }] }), ctx);
    const uploads = calls.filter((call) => call.url.includes('/p1/photos'));
    expect(uploads.map((call) => new URLSearchParams(String(call.body)).get('published'))).toEqual(['false', 'false']);
    const feed = new URLSearchParams(String(calls.find((call) => call.url.includes('/p1/feed'))!.body));
    expect(feed.get('attached_media[0]')).toBe('{"media_fbid":"ph1"}');
    expect(feed.get('attached_media[1]')).toBe('{"media_fbid":"ph2"}');
    expect(saved.at(-1)).toMatchObject({ postId: 'p1_902' });
  });

  it('never posts twice: a checkpointed post id ends the node at once', async () => {
    const { ctx, calls } = context([[has('/p1_777'), { permalink_url: 'https://x' }]], { values, checkpoint: { postId: 'p1_777' } });
    await facebookPostTool.execute(input(), ctx);
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('schedules inside Facebook\'s window and refuses outside it, or an empty post', async () => {
    const now = Date.parse('2026-09-13T12:00:00Z');
    expect(scheduleOf(undefined, now)).toBeNull();
    expect(scheduleOf('2026-09-13T13:00:00Z', now)).toBe(Date.parse('2026-09-13T13:00:00Z') / 1000);
    expect(() => scheduleOf('2026-09-13T12:05:00Z', now)).toThrow(ToolPermanentError);
    expect(() => scheduleOf('2026-11-13T12:00:00Z', now)).toThrow(ToolPermanentError);
    const { ctx } = context([], { values });
    await expect(facebookPostTool.execute(input({ message: '' }), ctx)).rejects.toBeInstanceOf(ToolPermanentError);
  });

  it('is a non-retried publisher the worker records', () => {
    const manifest = resolveToolManifest(facebookPostTool);
    expect(manifest.idempotent).toBe(false);
    expect(manifest.social).toEqual({ platform: 'FACEBOOK', role: 'publish' });
  });

  it('reads a post back with reactions, comments and shares, and no invented views', () => {
    expect(isPagePost('123_456')).toBe(true);
    expect(isPagePost('1741503110403438')).toBe(false);
    const stats = facebookToStats(
      { id: '123_456', message: 'Hi\n#x', reactions: { summary: { total_count: 9 } }, comments: { summary: { total_count: 2 } }, shares: { count: 3 } },
      new Map(),
    );
    expect(stats).toMatchObject({ views: null, likes: 9, comments: 2, shares: 3, title: 'Hi', extra: { kind: 'POST' } });
  });
});

describe('facebook.delete', () => {
  const PAGES = { values: { pageTokens: JSON.stringify({ p1: 'PAGE_1', p2: 'PAGE_2' }) } };
  const input = (postId: string) => facebookDeleteTool.inputSchema.parse({ account: 'cred_fb', postId });

  it('deletes with the Page token that owns the post, trying each in turn', async () => {
    let tried = 0;
    const { ctx, calls } = context(
      [[(url, method) => method === 'DELETE' && url.includes('/v-1') && ++tried === 1, { error: { code: 10, message: 'Permission denied' } }, 403],
       [has('/v-1', 'DELETE'), { success: true }]],
      PAGES,
    );
    const result = (await facebookDeleteTool.execute(input('v-1'), ctx)) as { output: { deleted: Record<string, unknown> } };
    expect(result.output.deleted).toEqual({ platform: 'FACEBOOK', externalId: 'v-1', alreadyGone: false });
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(2);
  });

  it('reports a post already deleted as gone, not as a failure', async () => {
    const { ctx } = context(
      [[has('/v-gone', 'DELETE'), { error: { code: 100, error_subcode: 33, message: 'Unsupported delete request.' } }, 400]],
      PAGES,
    );
    const result = (await facebookDeleteTool.execute(input('v-gone'), ctx)) as { output: { deleted: { alreadyGone: boolean } } };
    expect(result.output.deleted.alreadyGone).toBe(true);
  });

  it('fails on an app restriction rather than hiding a post that is still up', async () => {
    const { ctx } = context(
      [[has('/v-1', 'DELETE'), { error: { code: 200, message: 'API access blocked.' } }, 400]],
      PAGES,
    );
    await expect(facebookDeleteTool.execute(input('v-1'), ctx)).rejects.toBeInstanceOf(MetaAppRestrictedError);
  });
});
