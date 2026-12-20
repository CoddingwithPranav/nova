import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { publishedPostSchema } from '@homelab/shared';
import { ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { chunkPlan, chunkRange, classifyTikTokError } from './client.js';
import { tiktokPublishTool } from './publish.js';
import { toStats } from './stats.js';

const MB = 1024 * 1024;

type Route = [fragment: string, body: unknown, status?: number];

function context(routes: Route[], options: { bytes?: number; checkpoint?: Record<string, unknown> | null } = {}) {
  const bytes = options.bytes ?? 11;
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
  const saved: Record<string, unknown>[] = [];
  const request = vi.fn(async (url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
    const route = routes.find(([fragment]) => url.includes(fragment));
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
    credentials: { get: vi.fn(async () => ({ accessToken: 'act.1', accountHandle: '@toonlab' })) },
    reportProgress: vi.fn(async () => undefined),
    saveArtifact: vi.fn(),
    readArtifact: vi.fn(async () => ({
      id: 'art_1',
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      bytes,
      kind: 'VIDEO',
      // Delivered in uneven pieces, as a real object-store stream is.
      stream: Readable.from(pieces(bytes, 3 * MB + 7)),
    })),
  } as unknown as ToolContext;
  return { ctx, calls, saved };
}

function* pieces(total: number, size: number) {
  for (let sent = 0; sent < total; sent += size) yield Buffer.alloc(Math.min(size, total - sent), 1);
}

const OK = { error: { code: 'ok' } };
const creator = (levels: string[]) => ({ data: { privacy_level_options: levels, creator_nickname: 'toon' }, ...OK });

describe('chunkPlan', () => {
  it('sends a file under 5 MB whole', () => {
    expect(chunkPlan(3 * MB)).toEqual({ chunkSize: 3 * MB, count: 1 });
  });

  it('sends a file between 5 MB and the preferred chunk whole — a chunk larger than the file is "invalid"', () => {
    // 7,015,637 bytes, a real ten-second short: chunk_size 10 MB with one
    // chunk was refused by TikTok as "The chunk size is invalid". A single
    // chunk must be exactly the file.
    expect(chunkPlan(7_015_637)).toEqual({ chunkSize: 7_015_637, count: 1 });
  });

  it('rounds the count down, so the remainder rides on the last chunk', () => {
    const plan = chunkPlan(25 * MB + 123);
    expect(plan).toEqual({ chunkSize: 10 * MB, count: 2 });
    expect(chunkRange(25 * MB + 123, plan, 1)).toEqual({ start: 10 * MB, end: 25 * MB + 122 });
  });
});

describe('classifyTikTokError', () => {
  it('keeps the code beside the message, and reads the guidelines wording as the private-account rule', () => {
    const error = classifyTikTokError(
      400,
      { code: 'unaudited_client_can_only_post_to_private_accounts', message: 'Please review our integration guidelines at https://developers.tiktok.com/doc/content-sharing-guidelines/' },
      'Starting the post',
    );
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(error.message).toContain('(unaudited_client_can_only_post_to_private_accounts)');
    expect((error as ToolPermanentError).remediation).toContain('Private account');

    const anonymous = classifyTikTokError(400, { message: 'Please review our integration guidelines at …' }, 'Starting the post');
    expect((anonymous as ToolPermanentError).remediation).toContain('Private account');
  });
});

describe('tiktok.publish', () => {
  const input = (over: Record<string, unknown> = {}) =>
    tiktokPublishTool.inputSchema.parse({ account: 'cred_tt', video: 'art_1', caption: 'Cat sketch #funny', ...over });

  it('asks creator_info first and refuses a privacy TikTok will not accept', async () => {
    const { ctx, calls } = context([['creator_info', creator(['SELF_ONLY'])]]);
    await expect(tiktokPublishTool.execute(input({ privacy: 'PUBLIC_TO_EVERYONE' }), ctx)).rejects.toMatchObject({
      remediation: expect.stringMatching(/Only me/),
    });
    expect(calls.some((call) => call.url.includes('/video/init/'))).toBe(false);
  });

  it('uploads in ordered chunks with exact ranges, then waits for the post', async () => {
    const size = 25 * MB + 123;
    const { ctx, calls, saved } = context(
      [
        ['creator_info', creator(['SELF_ONLY'])],
        ['/video/init/', { data: { publish_id: 'v_pub_1', upload_url: 'https://upload.tiktok.example/x' }, ...OK }],
        ['upload.tiktok.example', {}, 206],
        ['/status/fetch/', { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [] }, ...OK }],
      ],
      { bytes: size },
    );
    const result = (await tiktokPublishTool.execute(input(), ctx)) as { output: Record<string, unknown> };

    const init = JSON.parse(String(calls.find((call) => call.url.includes('/video/init/'))!.body)) as {
      post_info: Record<string, unknown>;
      source_info: Record<string, unknown>;
    };
    expect(init.source_info).toEqual({ source: 'FILE_UPLOAD', video_size: size, chunk_size: 10 * MB, total_chunk_count: 2 });
    expect(init.post_info['privacy_level']).toBe('SELF_ONLY');
    expect(init.post_info['is_aigc']).toBe(true);

    const ranges = calls.filter((call) => call.method === 'PUT').map((call) => call.headers['content-range']);
    expect(ranges).toEqual([`bytes 0-${10 * MB - 1}/${size}`, `bytes ${10 * MB}-${size - 1}/${size}`]);

    expect(saved[0]).toEqual({ publishId: 'v_pub_1', uploaded: false });
    // Private: no public id, so the publish id is the only handle.
    expect(publishedPostSchema.parse(result.output['published']).externalId).toBe('publish:v_pub_1');
  });

  it('builds the public URL when TikTok returns a post id', async () => {
    const { ctx } = context([
      ['creator_info', creator(['PUBLIC_TO_EVERYONE', 'SELF_ONLY'])],
      ['/video/init/', { data: { publish_id: 'p2', upload_url: 'https://upload.tiktok.example/y' }, ...OK }],
      ['upload.tiktok.example', {}, 201],
      ['/status/fetch/', { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [7412345] }, ...OK }],
    ]);
    const result = (await tiktokPublishTool.execute(input({ privacy: 'PUBLIC_TO_EVERYONE' }), ctx)) as {
      output: { url: string; postId: string };
    };
    expect(result.output.url).toBe('https://www.tiktok.com/@toonlab/video/7412345');
  });

  it('polls a post an earlier attempt already uploaded, without posting again', async () => {
    const { ctx, calls } = context(
      [['/status/fetch/', { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [] }, ...OK }]],
      { checkpoint: { publishId: 'v_pub_1', uploaded: true } },
    );
    await tiktokPublishTool.execute(input(), ctx);
    expect(calls.map((call) => call.url).some((url) => url.includes('/video/init/'))).toBe(false);
  });

  it('turns a failed post into its reason and the fix', async () => {
    const { ctx } = context(
      [['/status/fetch/', { data: { status: 'FAILED', fail_reason: 'frame_rate_check_failed' }, ...OK }]],
      { checkpoint: { publishId: 'v', uploaded: true } },
    );
    await expect(tiktokPublishTool.execute(input(), ctx)).rejects.toThrow(/frame_rate_check_failed/);
  });
});

describe('TikTok errors and stats', () => {
  it('classifies the codes a publisher meets', () => {
    expect(classifyTikTokError(401, { code: 'access_token_invalid' }, 'x')).toBeInstanceOf(ToolPermanentError);
    expect(classifyTikTokError(200, { code: 'spam_risk_too_many_posts' }, 'x')).toBeInstanceOf(ToolPermanentError);
    expect(classifyTikTokError(429, { code: 'rate_limit_exceeded' }, 'x')).toBeInstanceOf(ToolTransientError);
  });

  it('maps the Display API video', () => {
    expect(
      toStats({ id: '74', title: '', video_description: 'Cat\n#x', create_time: 1757664000, view_count: 900, like_count: 80, comment_count: 5, share_count: 7 }),
    ).toMatchObject({ externalId: '74', title: 'Cat', views: 900, likes: 80, comments: 5, shares: 7, reach: null });
  });
});
