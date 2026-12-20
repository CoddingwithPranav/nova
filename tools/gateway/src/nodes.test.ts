import { Readable } from 'node:stream';
import { ORIGINALITY_HINT, withSafety } from './common.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, type ToolContext, noCheckpoint } from '@homelab/tool-sdk';
import { unwrapToolResult } from '@homelab/shared';
import { imageTool } from './image.js';
import { musicTool } from './music.js';
import { researchTool } from './research.js';

/**
 * The research, music and image nodes against the gateway's documented bodies.
 * (The chat nodes' tests left with the chat nodes, 2026-09-18.)
 *
 * As with the video tests, every response below is copied from the gateway's
 * own schemas rather than invented — including the parts that are easy to get
 * wrong from memory: the answer lives at `choices[0].message.content`, Gemini's
 * research report is `report` and not `text`, Flow Music returns **two**
 * assets, and an AI Mode chat this node opened has to be deleted again.
 */

beforeAll(() => {
  process.env['APIWRAPPER_POLL_INTERVAL_MS'] = '1';
  process.env['APIWRAPPER_FLOW_PACING_MS'] = '0';
});

interface FakeResponse {
  status: number;
  body?: unknown;
  stream?: boolean;
  contentType?: string;
}

function gatewayFake(routes: (url: string, init: { method: string }) => FakeResponse) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const request = vi.fn(async (url: string, init: Record<string, unknown> = {}) => {
    const method = (init['method'] as string) ?? 'GET';
    const body = init['body'] ? JSON.parse(init['body'] as string) : undefined;
    calls.push({ url, method, body });

    const answer = routes(url, { method });
    return {
      status: answer.status,
      statusText: 'OK',
      headers: { 'content-type': answer.contentType ?? 'application/json' },
      url,
      redirects: [],
      durationMs: 3,
      ...(answer.stream
        ? { stream: Readable.from([Buffer.from('bytes')]) }
        : { body: Buffer.from(JSON.stringify(answer.body ?? {})) }),
    };
  });
  return { request, calls };
}

function ctx(http: { request: unknown }, over: Partial<ToolContext> = {}): ToolContext {
  return {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    http,
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    assignedCredentialId: null,
    checkpoint: noCheckpoint(),
    credentials: {
      get: vi.fn(async () => ({ baseUrl: 'http://gateway.lan:8000', apiKey: 'wrapper-key' })),
    },
    reportProgress: vi.fn(async () => undefined),
    saveArtifact: vi.fn(async (_data: unknown, options: { filename: string; kind: string }) => ({
      id: `art-${options.kind.toLowerCase()}`,
      filename: options.filename,
      kind: options.kind,
      mimeType: options.kind === 'AUDIO' ? 'audio/mpeg' : 'image/png',
      bytes: 2048,
    })),
    readArtifact: vi.fn(),
    // An empty, in-memory `ctx.memory` (music remembers which account made a track).
    memory: { recent: vi.fn(async () => []), append: vi.fn(async () => undefined) },
    ...over,
  } as unknown as ToolContext;
}


describe('Deep Research', () => {
  it('submits, polls and returns the markdown report with its sources', async () => {
    let polls = 0;
    const http = gatewayFake((url) => {
      if (url.endsWith('/gemini/v1/research')) {
        return { status: 202, body: { id: 'r-1', status: 'queued' } };
      }
      if (url.includes('/v1/research/r-1')) {
        polls += 1;
        if (polls < 2) {
          return { status: 200, body: { id: 'r-1', status: 'running', title: 'A plan', eta: '10m' } };
        }
        return {
          status: 200,
          body: {
            id: 'r-1',
            status: 'completed',
            title: 'Battery passports',
            report: '# Report\n\nBody.',
            sources: [{ id: 1, title: 'Regulation', url: 'https://eur-lex.example/1' }],
          },
        };
      }
      throw new Error(`unexpected call: ${url}`);
    });

    const input = researchTool.inputSchema.parse({
      topic: 'battery passports',
      researchTimeout: 20,
      credentialId: 'cred-1',
    });
    const { output } = unwrapToolResult(await researchTool.execute(input, ctx(http)));

    expect(output).toMatchObject({
      report: '# Report\n\nBody.',
      title: 'Battery passports',
      provider: 'gemini',
      model: 'gemini-pro',
      chatId: null,
    });
    // Minutes in the field, seconds on the wire.
    expect(http.calls[0]!.body).toMatchObject({ timeout: 1200, model: 'gemini-pro' });
    expect((output as { sources: { url: string }[] }).sources[0]!.url).toBe(
      'https://eur-lex.example/1',
    );
    expect(polls).toBe(2);
  });

  it('reports a timed-out report as permanent, naming the budget', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/gemini/v1/research')) {
        return { status: 202, body: { id: 'r-2', status: 'queued' } };
      }
      return {
        status: 200,
        body: {
          id: 'r-2',
          status: 'timed_out',
          error: 'Polling timed out. Gemini may still be running the report server-side.',
        },
      };
    });
    const input = researchTool.inputSchema.parse({ topic: 't', credentialId: 'cred-1' });

    // Permanent, not transient: retrying restarts a quarter-hour report and
    // spends the account's Deep Research quota a second time.
    await expect(researchTool.execute(input, ctx(http))).rejects.toBeInstanceOf(ToolPermanentError);
  });


});

describe('Text to Music', () => {
  it('calls Gemini synchronously and skips the visualiser unless asked', async () => {
    // No 202 and no job id: this route blocks and then hands back the track.
    const http = gatewayFake((url) => {
      if (url.endsWith('/gemini/v1/music')) {
        return {
          status: 200,
          body: {
            text: 'Here it is.',
            model: 'gemini-3-pro',
            assets: [
              { kind: 'audio', url: '/files/track.mp3' },
              { kind: 'video', url: '/files/track.mp4' },
            ],
          },
        };
      }
      if (url.includes('/files/')) return { status: 200, stream: true, contentType: 'audio/mpeg' };
      throw new Error(`unexpected call: ${url}`);
    });

    const input = musicTool.inputSchema.parse({ prompt: 'warm tape', credentialId: 'cred-1' });
    const { output } = unwrapToolResult(await musicTool.execute(input, ctx(http)));

    expect(http.calls[0]!.body).toEqual({
      prompt: 'warm tape',
      pro: true,
      download_type: 'audio',
    });
    expect(output).toMatchObject({ provider: 'gemini', video: null, artifactId: 'art-audio' });
    // The visualiser came back anyway and was not stored.
    expect(http.calls.some((call) => call.url.endsWith('track.mp4'))).toBe(false);
  });

  it('keeps the visualiser when it is asked for', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/gemini/v1/music')) {
        return {
          status: 200,
          body: {
            assets: [
              { kind: 'audio', url: '/files/track.mp3' },
              { kind: 'video', url: '/files/track.mp4' },
            ],
          },
        };
      }
      if (url.includes('/files/')) return { status: 200, stream: true, contentType: 'audio/mpeg' };
      throw new Error(`unexpected call: ${url}`);
    });

    const input = musicTool.inputSchema.parse({
      prompt: 'warm tape',
      alsoStoreVideo: true,
      credentialId: 'cred-1',
    });
    const { output } = unwrapToolResult(await musicTool.execute(input, ctx(http)));

    expect(http.calls[0]!.body).toMatchObject({ download_type: 'both' });
    expect((output as { video: unknown }).video).not.toBeNull();
  });

  it('fails rather than reporting success with no track', async () => {
    const http = gatewayFake(() => ({ status: 200, body: { assets: [] } }));
    const input = musicTool.inputSchema.parse({ prompt: 'x', credentialId: 'cred-1' });
    await expect(musicTool.execute(input, ctx(http))).rejects.toThrow(/without returning a track/);
  });
});

describe('Text to Image', () => {
  it('redraws with the redesign hint when the orchestrator asked, and with the reference hint when a source picture is attached', async () => {
    const { REDESIGN_HINT, REFERENCE_REDESIGN_HINT } = await import('./common.js');
    const http = gatewayFake((url) => {
      if (url.endsWith('/gemini/v1/image')) {
        return { status: 200, body: { model: 'gemini-pro', text: null, assets: [{ kind: 'image', url: '/files/e.png' }] } };
      }
      if (url.includes('/files/')) return { status: 200, stream: true, contentType: 'image/png' };
      throw new Error(`unexpected call: ${url}`);
    });
    const redesign = { previous: { nodeState: { redesign: true } }, save: vi.fn(), clear: vi.fn() } as unknown as ToolContext['checkpoint'];
    const readArtifact = vi.fn(async () => ({
      id: 'art-src', filename: 'sheet.png', mimeType: 'image/png', bytes: 9, kind: 'IMAGE' as const, stream: Readable.from([Buffer.from('png-bytes')]),
    })) as unknown as ToolContext['readArtifact'];

    // No reference: the scene's characters are redesigned.
    const plain = ctx(http, { checkpoint: redesign });
    const { output: one } = unwrapToolResult(await imageTool.execute(imageTool.inputSchema.parse({ provider: 'gemini', prompt: 'a kite', credentialId: 'cred-1' }), plain));
    expect((http.calls[0]!.body as { prompt: string }).prompt.startsWith(REDESIGN_HINT)).toBe(true);
    // A reference: the character stays, the scene changes.
    const referenced = ctx(http, { checkpoint: redesign, readArtifact });
    unwrapToolResult(await imageTool.execute(imageTool.inputSchema.parse({ provider: 'gemini', prompt: 'a kite', image: 'art-src', credentialId: 'cred-1' }), referenced));
    const second = http.calls.filter((call) => call.method === 'POST')[1]!.body as { prompt: string };
    expect(second.prompt.startsWith(REFERENCE_REDESIGN_HINT)).toBe(true);
    expect(second.prompt).not.toContain(REDESIGN_HINT);
    // The stored prompt is still what was typed, and the file says it was redrawn.
    expect(one.prompt).toBe('a kite');
    const saved = (plain.saveArtifact as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { metadata: Record<string, unknown> };
    expect(saved.metadata['redesigned']).toBe(true);
  });

  it('attaches a source picture as base64 for Gemini and ChatGPT, and never for Flow', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/gemini/v1/image')) {
        return { status: 200, body: { model: 'gemini-pro', text: null, assets: [{ kind: 'image', url: '/files/e.png' }] } };
      }
      if (url.endsWith('/chatgpt/v1/images/generations')) {
        return { status: 200, body: { model: 'chatgpt-web-image', created: 1, data: [{ url: '/files/e.png' }] } };
      }
      if (url.endsWith('/flow/v1/images/generations')) {
        return { status: 200, body: { model: 'flow-image', created: 1, data: [{ url: '/files/e.png' }] } };
      }
      if (url.includes('/files/')) return { status: 200, stream: true, contentType: 'image/png' };
      throw new Error(`unexpected call: ${url}`);
    });
    const context = ctx(http, {
      readArtifact: vi.fn(async () => ({
        id: 'art-src',
        filename: 'still.png',
        mimeType: 'image/png',
        bytes: 9,
        kind: 'IMAGE' as const,
        stream: Readable.from([Buffer.from('png-bytes')]),
      })) as unknown as ToolContext['readArtifact'],
    });
    const expected = `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`;

    for (const provider of ['gemini', 'chatgpt', 'flow'] as const) {
      const input = imageTool.inputSchema.parse({ provider, prompt: 'make the sky purple', image: 'art-src', credentialId: 'cred-1' });
      unwrapToolResult(await imageTool.execute(input, context));
    }
    const sent = http.calls.filter((call) => call.method === 'POST').map((call) => [call.url.split('/')[3], (call.body as { image?: string }).image]);
    expect(sent).toEqual([
      ['gemini', expected],
      ['chatgpt', expected],
      ['flow', undefined],
    ]);
  });

  it("sends Flow its composer settings, and never a model it has no field for", async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/flow/v1/images/generations')) {
        return {
          status: 200,
          body: {
            model: 'flow-image',
            created: 1,
            data: [{ url: '/files/x.png', revised_prompt: 'a brass orrery, lit' }],
          },
        };
      }
      if (url.includes('/files/')) return { status: 200, stream: true, contentType: 'image/png' };
      throw new Error(`unexpected call: ${url}`);
    });

    const input = imageTool.inputSchema.parse({
      provider: 'flow',
      prompt: 'a brass orrery',
      // A graph saved when the node still had a `model` field: the value is
      // dropped at parse and never reaches the wire — no image route honours one.
      model: 'gpt-image-1',
      aspectRatio: '9:16',
      credentialId: 'cred-1',
    });
    const { output } = unwrapToolResult(await imageTool.execute(input, ctx(http)));

    // `output_count` goes whether or not it was chosen: the composer is sticky
    // per project, so an untouched project on x2 draws and charges for two.
    // The prompt carries the still-image steering hint on the wire — see the
    // dedicated test below — since Flow's account default model has reported
    // producing a video for a plain description like this one.
    expect(http.calls[0]!.body).toEqual({
      prompt: withSafety(`${ORIGINALITY_HINT}Generate a single still image, not a video: a brass orrery`),
      output_count: 1,
      aspect_ratio: '9:16',
    });
    expect(output).toMatchObject({
      success: true,
      provider: 'flow',
      artifactId: 'art-image',
      revisedPrompt: 'a brass orrery, lit',
      // The stored/returned prompt stays exactly what was typed — only the
      // wire request gets the steering prefix.
      prompt: 'a brass orrery',
    });
  });

  it('steers Flow toward a still image, since it has reported producing a video instead', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/flow/v1/images/generations')) {
        return { status: 200, body: { model: 'flow-image', created: 1, data: [{ url: '/files/x.png' }] } };
      }
      if (url.includes('/files/')) return { status: 200, stream: true, contentType: 'image/png' };
      throw new Error(`unexpected call: ${url}`);
    });

    const input = imageTool.inputSchema.parse({
      provider: 'flow',
      prompt: 'a barreleye fish drifting in the dark, its dome glowing green',
      credentialId: 'cred-1',
    });
    await imageTool.execute(input, ctx(http));

    expect(http.calls[0]!.body).toMatchObject({
      prompt: withSafety(`${ORIGINALITY_HINT}Generate a single still image, not a video: a barreleye fish drifting in the dark, its dome glowing green`),
    });
  });

  it('does not double up when the prompt already says image, photo or still', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/flow/v1/images/generations')) {
        return { status: 200, body: { model: 'flow-image', created: 1, data: [{ url: '/files/x.png' }] } };
      }
      if (url.includes('/files/')) return { status: 200, stream: true, contentType: 'image/png' };
      throw new Error(`unexpected call: ${url}`);
    });

    const input = imageTool.inputSchema.parse({
      provider: 'flow',
      prompt: withSafety(`${ORIGINALITY_HINT}a video of nothing — just checking the guard does not fire twice`),
      credentialId: 'cred-1',
    });
    await imageTool.execute(input, ctx(http));

    // "video" is already in the prompt, so the hint is not prepended a
    // second time — the guard only checks for its own trigger words, it does
    // not un-say them.
    expect(http.calls[0]!.body).toMatchObject({
      prompt: withSafety(`${ORIGINALITY_HINT}a video of nothing — just checking the guard does not fire twice`),
    });
  });

  it("takes Gemini's own route, whose body is shaped differently", async () => {
    // `/gemini/v1/image` returns the wrapper's generic generation shape —
    // `assets[]` — not the OpenAI-shaped `data[]` the other four use.
    const http = gatewayFake((url) => {
      if (url.endsWith('/gemini/v1/image')) {
        return {
          status: 200,
          body: {
            text: 'Here you go.',
            model: 'gemini-3-pro',
            assets: [
              { kind: 'image', url: '/files/g.png' },
              { kind: 'video', url: '/files/ignore.mp4' },
            ],
          },
        };
      }
      if (url.includes('/files/')) return { status: 200, stream: true, contentType: 'image/png' };
      throw new Error(`unexpected call: ${url}`);
    });

    const input = imageTool.inputSchema.parse({ prompt: 'an orrery', credentialId: 'cred-1' });
    const { output } = unwrapToolResult(await imageTool.execute(input, ctx(http)));

    // gemini-pro, because the lighter tiers answer in text instead of calling
    // the account's image tool.
    expect(http.calls[0]!.body).toEqual({ prompt: withSafety(`${ORIGINALITY_HINT}an orrery`), model: 'gemini-pro' });
    expect(output).toMatchObject({ provider: 'gemini', artifactId: 'art-image' });
    // A video asset in the same payload is not an image and is not stored.
    expect((output as { images: unknown[] }).images).toHaveLength(1);
  });

  it('fails with a useful reason when the provider returns no image', async () => {
    const http = gatewayFake(() => ({ status: 200, body: { model: 'x', created: 1, data: [] } }));
    const input = imageTool.inputSchema.parse({
      provider: 'qwen',
      prompt: 'anything',
      credentialId: 'cred-1',
    });
    await expect(imageTool.execute(input, ctx(http))).rejects.toThrow(/without an image/);
  });
});

describe('Flow drawing a video for a still prompt', () => {
  it('tries the other Flow accounts, then is transient so the second attempt goes out with the hint', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/flow/v1/limits')) {
        return { status: 200, body: { accounts: [{ account: 'f1', usable: true }, { account: 'f2', usable: true }] } };
      }
      return {
        status: 422,
        body: { detail: 'Flow produced video rather than image for this prompt: the saved bytes are .mp4.' },
      };
    });
    const input = imageTool.inputSchema.parse({ provider: 'flow', prompt: 'a red boat', credentialId: 'c' });
    await expect(imageTool.execute(input, ctx(http))).rejects.toMatchObject({
      name: 'ToolTransientError',
      message: expect.stringMatching(/produced video rather than image/),
    });
    // The hint was already on the wire, and every account was asked.
    expect((http.calls[0]!.body as { prompt: string }).prompt).toMatch(/Generate a single still image, not a video: /);
    const draws = http.calls.filter((call) => call.url.endsWith('/images/generations'));
    expect(draws.map((call) => (call.body as { account?: string }).account)).toEqual([undefined, 'f1', 'f2']);
  });

  it('draws on the account that answers with a picture', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/flow/v1/limits')) {
        return { status: 200, body: { accounts: [{ account: 'f1', usable: true }, { account: 'f2', usable: true }] } };
      }
      if (url.endsWith('/images/generations')) {
        return { status: 422, body: { detail: 'Flow produced video rather than image for this prompt.' } };
      }
      return { status: 200, stream: true, contentType: 'image/jpeg' };
    });
    // The unpinned call and f1 answer with a clip; f2 with a picture.
    let draws = 0;
    const original = http.request.getMockImplementation()!;
    http.request.mockImplementation(async (url: string, init: Record<string, unknown> = {}) => {
      if (url.endsWith('/images/generations')) {
        draws += 1;
        if (draws === 3) {
          http.calls.push({ url, method: 'POST', body: JSON.parse(init['body'] as string) });
          return { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, url, redirects: [], durationMs: 1, body: Buffer.from(JSON.stringify({ model: 'flow-image', data: [{ url: '/files/p.jpeg' }], account: 'f2' })) };
        }
      }
      return original(url, init);
    });
    const input = imageTool.inputSchema.parse({ provider: 'flow', prompt: 'a red boat', credentialId: 'c' });
    const { output, extras } = unwrapToolResult(await imageTool.execute(input, ctx(http)));
    expect(output).toMatchObject({ provider: 'flow' });
    expect(extras.metadata).toMatchObject({ account: 'f2' });
  });
});

describe("ChatGPT's image allowance spent", () => {
  const spent = {
    status: 422,
    body: {
      detail:
        "ChatGPT did not return a generated image. Image generation needs the account's image tool and remaining quota. ChatGPT replied: You've hit the Free plan limit for image generations requests. You can create more images when the limit resets in 11 hours.",
    },
  };

  it('walks the ChatGPT accounts, then draws with Gemini rather than failing (nova, 2026-10-03)', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/chatgpt/v1/accounts')) {
        return { status: 200, body: { accounts: [{ id: 'c1', ready: true }, { id: 'c2', ready: true }] } };
      }
      if (url.endsWith('/gemini/v1/accounts')) return { status: 200, body: { accounts: [] } };
      if (url.endsWith('/chatgpt/v1/images/generations')) return spent;
      if (url.endsWith('/gemini/v1/image')) {
        return { status: 200, body: { model: 'gemini-pro', text: null, assets: [{ kind: 'image', url: '/files/g.png' }] } };
      }
      if (url.includes('/files/')) return { status: 200, stream: true, contentType: 'image/png' };
      throw new Error(`unexpected call: ${url}`);
    });
    const input = imageTool.inputSchema.parse({ provider: 'chatgpt', prompt: 'a thumbnail', credentialId: 'c' });
    const { output } = unwrapToolResult(await imageTool.execute(input, ctx(http)));
    expect((output as { provider: string }).provider).toBe('gemini');
    const chatgpt = http.calls.filter((call) => call.url.endsWith('/chatgpt/v1/images/generations'));
    expect(chatgpt.map((call) => (call.body as { account?: string }).account)).toEqual([undefined, 'c1', 'c2']);
  });

  it('is not a fallback for a refused prompt', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/chatgpt/v1/images/generations')) {
        return { status: 422, body: { detail: 'ChatGPT replied: This request violates our content policies.' } };
      }
      throw new Error(`unexpected call: ${url}`);
    });
    const input = imageTool.inputSchema.parse({ provider: 'chatgpt', prompt: 'x', credentialId: 'c' });
    await expect(imageTool.execute(input, ctx(http))).rejects.toBeInstanceOf(ToolPermanentError);
    expect(http.calls.some((call) => call.url.includes('/gemini/'))).toBe(false);
  });
});
