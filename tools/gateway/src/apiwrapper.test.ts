import { Readable } from 'node:stream';
import { ORIGINALITY_HINT, withSafety } from './common.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, ToolTransientError, type ToolContext, noCheckpoint } from '@homelab/tool-sdk';
import { unwrapToolResult } from '@homelab/shared';
import { geminiTextToVideoTool } from './gemini.js';
import {
  flowImageToVideoTool,
  flowTextToVideoTool,
  qwenImageToVideoTool,
  qwenTextToVideoTool,
} from './video.js';

/**
 * These exercise the seam, not the providers.
 *
 * Every gateway response below is copied from the api-wrapper's own OpenAPI
 * document: `202 {id, status}` on submit, `{status, assets:[{url}]}` on poll,
 * and a `/files/<name>` that is missing its wrapper prefix. That last one is
 * the detail worth a test — fetching the reported path verbatim gets a 404
 * from the gateway root.
 */

// The loop's real interval is five seconds, which is right against a
// generation that takes minutes and wrong for a test that only needs to prove
// it polls more than once.
beforeAll(() => {
  process.env['APIWRAPPER_POLL_INTERVAL_MS'] = '1';
  process.env['APIWRAPPER_FLOW_PACING_MS'] = '0';
});

interface FakeResponse {
  status: number;
  body?: unknown;
  stream?: boolean;
}

function gatewayFake(routes: (url: string, init: { method?: string }) => FakeResponse) {
  const calls: { url: string; method: string; body: unknown; headers: Record<string, string> }[] =
    [];
  const request = vi.fn(async (url: string, init: Record<string, unknown> = {}) => {
    const method = (init['method'] as string) ?? 'GET';
    const headers = (init['headers'] as Record<string, string>) ?? {};
    const body = init['body'] ? JSON.parse(init['body'] as string) : undefined;
    calls.push({ url, method, body, headers });

    const answer = routes(url, { method });
    return {
      status: answer.status,
      statusText: 'OK',
      headers: { 'content-type': answer.stream ? 'video/mp4' : 'application/json' },
      url,
      redirects: [],
      durationMs: 5,
      ...(answer.stream
        ? { stream: Readable.from([Buffer.from('clip-bytes')]) }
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
    saveArtifact: vi.fn(async () => ({
      id: 'art-video',
      filename: 'clip.mp4',
      kind: 'VIDEO' as const,
      mimeType: 'video/mp4',
      bytes: 4096,
    })),
    readArtifact: vi.fn(async () => ({
      id: 'art-src',
      filename: 'still.png',
      mimeType: 'image/png',
      bytes: 12,
      kind: 'IMAGE' as const,
      stream: Readable.from([Buffer.from('png-bytes')]),
    })),
    ...over,
  } as unknown as ToolContext;
}

/** Submitted, then queued, then running, then done — as the gateway behaves. */
function videoRoutes(options: { wrapper: string; assetUrl?: string } = { wrapper: 'flow' }) {
  let polls = 0;
  return (url: string) => {
    if (url.endsWith(`/${options.wrapper}/v1/video`)) {
      return { status: 202, body: { id: 'gw-7', status: 'queued' } };
    }
    if (url.includes('/v1/video/gw-7')) {
      polls += 1;
      if (polls < 2) return { status: 200, body: { id: 'gw-7', status: 'running' } };
      return {
        status: 200,
        body: {
          id: 'gw-7',
          status: 'completed',
          assets: [{ url: options.assetUrl ?? '/files/abc.mp4' }],
        },
      };
    }
    if (url.includes('/files/')) return { status: 200, stream: true };
    throw new Error(`unexpected call: ${url}`);
  };
}

describe('Flow Text to Video', () => {
  it('submits to Flow, polls, downloads and stores the clip', async () => {
    const http = gatewayFake(videoRoutes({ wrapper: 'flow' }));
    const context = ctx(http);
    const input = flowTextToVideoTool.inputSchema.parse({
      prompt: 'a paper boat',
      duration: 6,
      resolution: '720p',
      credentialId: 'cred-1',
    });

    const returned = await flowTextToVideoTool.execute(input, context);
    const { output } = unwrapToolResult(returned);

    expect(output).toMatchObject({
      success: true,
      artifactId: 'art-video',
      provider: 'flow',
      gatewayJobId: 'gw-7',
      video: { type: 'file', artifactId: 'art-video', mimeType: 'video/mp4' },
    });

    const submit = http.calls[0]!;
    expect(submit.url).toBe('http://gateway.lan:8000/flow/v1/video');
    // snake_case on the wire: the gateway's schema, not this schema's. Two
    // fields are sent whether or not the operator touched them — `output_count`
    // because Flow's panel is sticky and an untouched project on x2 bills twice
    // for every request, and `mode` because agent mode waits for an approval
    // click nothing here can give.
    // Omni 1.2 at 15 s always — the 6 s this graph asked for is ignored
    // (operator, 2026-11-07) — and the prompt carries the video hint, since
    // Omni picks the media type from the wording.
    expect(submit.body).toEqual({
      prompt: withSafety(`${ORIGINALITY_HINT}Generate a video clip, not a still image: a paper boat`),
      output_count: 1,
      mode: 'direct',
      model: 'Omni 1.2',
      duration: 15,
      resolution: '720p',
    });
    expect(submit.headers['x-api-key']).toBe('wrapper-key');
  });

  it('resumes the gateway job an earlier attempt submitted, paying nothing twice', async () => {
    // The worker died after the submit and before the poll finished. The
    // retry finds the job id in its checkpoint, makes no POST — and no
    // pacing wait — and goes straight to asking whether it finished.
    const http = gatewayFake(videoRoutes({ wrapper: 'flow' }));
    const context = ctx(http, {
      checkpoint: noCheckpoint({ wrapper: 'flow', path: '/v1/video', gatewayJobId: 'gw-7', account: 'a1' }),
    });
    const returned = await flowTextToVideoTool.execute(
      flowTextToVideoTool.inputSchema.parse({ prompt: 'a paper boat', credentialId: 'cred-1' }),
      context,
    );
    const { output, extras } = unwrapToolResult(returned);

    expect(output).toMatchObject({ success: true, gatewayJobId: 'gw-7' });
    expect(http.calls.map((call) => call.method)).not.toContain('POST');
    expect(http.calls[0]!.url).toBe('http://gateway.lan:8000/flow/v1/video/gw-7');
    expect(extras.metadata).toMatchObject({ resumed: true, gatewayJobId: 'gw-7' });
  });

  it('saves the gateway job id before it polls, so a crash mid-render can still find it', async () => {
    const saved: Record<string, unknown>[] = [];
    const http = gatewayFake(videoRoutes({ wrapper: 'flow' }));
    const context = ctx(http, {
      checkpoint: { previous: null, save: async (state) => void saved.push(state), clear: async () => undefined },
    });
    await flowTextToVideoTool.execute(
      flowTextToVideoTool.inputSchema.parse({ prompt: 'x', credentialId: 'c' }),
      context,
    );
    expect(saved[0]).toMatchObject({ wrapper: 'flow', path: '/v1/video', gatewayJobId: 'gw-7' });
  });

  it('joins the wrapper prefix onto the /files path the gateway reports', async () => {
    // The gateway reports `/files/abc.mp4` and serves it at
    // `/flow/files/abc.mp4`. Fetching the reported path verbatim is a 404.
    const http = gatewayFake(videoRoutes({ wrapper: 'flow' }));
    await flowTextToVideoTool.execute(
      flowTextToVideoTool.inputSchema.parse({ prompt: 'x', credentialId: 'c' }),
      ctx(http),
    );
    const download = http.calls.at(-1)!;
    expect(download.url).toBe('http://gateway.lan:8000/flow/files/abc.mp4');
  });

  it('reports the gateway\'s own reason when a provider session is down', async () => {
    const http = gatewayFake(() => ({
      status: 503,
      body: { detail: 'Flow session unavailable; sign in at labs.google in Firefox' },
    }));
    await expect(
      flowTextToVideoTool.execute(
        flowTextToVideoTool.inputSchema.parse({ prompt: 'x', credentialId: 'c' }),
        ctx(http),
      ),
    ).rejects.toThrow(/sign in at labs.google/);
  });

  it('treats a rejected API key as permanent, not as something to retry', async () => {
    const http = gatewayFake(() => ({ status: 401, body: { detail: 'Invalid API key' } }));
    await expect(
      flowTextToVideoTool.execute(
        flowTextToVideoTool.inputSchema.parse({ prompt: 'x', credentialId: 'c' }),
        ctx(http),
      ),
    ).rejects.toBeInstanceOf(ToolPermanentError);
  });

  it('treats an unreachable gateway as transient — it may come back', async () => {
    const http = {
      request: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    };
    await expect(
      flowTextToVideoTool.execute(
        flowTextToVideoTool.inputSchema.parse({ prompt: 'x', credentialId: 'c' }),
        ctx(http),
      ),
    ).rejects.toBeInstanceOf(ToolTransientError);
  });

  it('fails with the provider\'s reason when the job itself fails', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/v1/video')) return { status: 202, body: { id: 'gw-7', status: 'queued' } };
      return {
        status: 200,
        body: { id: 'gw-7', status: 'failed', error: 'daily video quota exhausted' },
      };
    });
    await expect(
      flowTextToVideoTool.execute(
        flowTextToVideoTool.inputSchema.parse({ prompt: 'x', credentialId: 'c' }),
        ctx(http),
      ),
    ).rejects.toThrow(/daily video quota exhausted/);
  });

  it('points at the Veo-vs-Omni cause when a Flow job fails, not just quota', async () => {
    // The gateway's own error already explains a specific failure ("produced
    // an image, not a clip") well; this is what makes the *node* say
    // something useful about it too, rather than only the generic "check
    // quota and session" note every other failure gets.
    const http = gatewayFake((url) => {
      if (url.endsWith('/v1/video')) return { status: 202, body: { id: 'gw-7', status: 'queued' } };
      return {
        status: 200,
        body: {
          id: 'gw-7',
          status: 'failed',
          error: 'Flow produced image rather than video for this prompt.',
        },
      };
    });
    // Transient, and only this failure: the composer chose a still for a
    // video prompt, which the second submission's explicit wording usually
    // fixes — so the tool's two attempts give it exactly one more go.
    await expect(
      flowTextToVideoTool.execute(
        flowTextToVideoTool.inputSchema.parse({ prompt: 'x', credentialId: 'c' }),
        ctx(http),
      ),
    ).rejects.toMatchObject({
      name: 'ToolTransientError',
      message: expect.stringMatching(/produced image rather than video/i),
      remediation: expect.stringMatching(/explicit video instruction/i),
    });

    // A composer read that failed is the page, not the input: transient, free.
    const composer = gatewayFake((url) => {
      if (url.endsWith('/v1/video')) return { status: 202, body: { id: 'gw-9', status: 'queued' } };
      return { status: 200, body: { id: 'gw-9', status: 'failed', error: "Flow's composer does not offer model=Veo 3.1 - Fast. Open the composer's settings panel." } };
    });
    await expect(
      flowTextToVideoTool.execute(
        flowTextToVideoTool.inputSchema.parse({ prompt: 'x', model: 'Veo 3.1 - Fast', credentialId: 'c' }),
        ctx(composer),
      ),
    ).rejects.toMatchObject({ name: 'ToolTransientError', remediation: expect.stringMatching(/display name/) });

    // Any other job failure stays permanent: a retry would spend credits on
    // the same answer.
    const quota = gatewayFake((url) => {
      if (url.endsWith('/v1/video')) return { status: 202, body: { id: 'gw-8', status: 'queued' } };
      return { status: 200, body: { id: 'gw-8', status: 'failed', error: 'daily quota exhausted' } };
    });
    await expect(
      flowTextToVideoTool.execute(
        flowTextToVideoTool.inputSchema.parse({ prompt: 'x', credentialId: 'c' }),
        ctx(quota),
      ),
    ).rejects.toMatchObject({ name: 'ToolPermanentError' });
  });

  it('refuses to run with no gateway configured, and says where to fix it', async () => {
    const http = gatewayFake(videoRoutes());
    await expect(
      flowTextToVideoTool.execute(
        flowTextToVideoTool.inputSchema.parse({ prompt: 'x' }),
        ctx(http, { assignedCredentialId: null }),
      ),
    ).rejects.toThrow(/No AI gateway was available/);
  });
});

describe('Qwen Text to Video', () => {
  it('sends the gateway nothing but the prompt', async () => {
    const http = gatewayFake(videoRoutes({ wrapper: 'qwen' }));
    const input = qwenTextToVideoTool.inputSchema.parse({
      prompt: 'a kite',
      credentialId: 'c',
    });
    await qwenTextToVideoTool.execute(input, ctx(http));
    expect(http.calls[0]!.body).toEqual({ prompt: withSafety(`${ORIGINALITY_HINT}a kite`) });
  });

  it('keeps the generic failure remediation — Wan has no model-choice ambiguity', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/v1/video')) return { status: 202, body: { id: 'gw-7', status: 'queued' } };
      return { status: 200, body: { id: 'gw-7', status: 'failed', error: 'session expired' } };
    });
    await expect(
      qwenTextToVideoTool.execute(
        qwenTextToVideoTool.inputSchema.parse({ prompt: 'x', credentialId: 'c' }),
        ctx(http),
      ),
    ).rejects.toMatchObject({ remediation: expect.stringMatching(/quota.*session/i) });
  });
});

describe('Flow Image to Video', () => {
  it('sends the source image inline, because the gateway cannot reach our storage', async () => {
    const http = gatewayFake(videoRoutes({ wrapper: 'flow' }));
    const input = flowImageToVideoTool.inputSchema.parse({
      image: { artifactId: 'art-src' },
      prompt: 'drift left',
      credentialId: 'c',
    });
    await flowImageToVideoTool.execute(input, ctx(http));

    const body = http.calls[0]!.body as { image: string };
    expect(body.image).toBe(`data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`);
  });

  it('sends 15 s with an image attached too, whatever the graph asked for', async () => {
    const http = gatewayFake(videoRoutes({ wrapper: 'flow' }));
    const input = flowImageToVideoTool.inputSchema.parse({
      image: { artifactId: 'art-src' },
      prompt: 'drift left',
      duration: 8,
      credentialId: 'c',
    });
    await flowImageToVideoTool.execute(input, ctx(http));

    expect(http.calls[0]!.body).toMatchObject({ model: 'Omni 1.2', duration: 15 });
  });

  it('steers a text prompt toward video whenever no Veo model is named', async () => {
    // The default model is omni-modal and the same plain description made an
    // MP4 once and a JPEG the next time, on the same account.
    const http = gatewayFake(videoRoutes({ wrapper: 'flow' }));
    const input = flowTextToVideoTool.inputSchema.parse({ prompt: 'a red boat', credentialId: 'c' });
    await flowTextToVideoTool.execute(input, ctx(http));
    expect(http.calls[0]!.body).toMatchObject({ prompt: withSafety(`${ORIGINALITY_HINT}Generate a video clip, not a still image: a red boat`) });

    const omni = gatewayFake(videoRoutes({ wrapper: 'flow' }));
    await flowTextToVideoTool.execute(
      flowTextToVideoTool.inputSchema.parse({ prompt: 'a red boat', model: 'Omni 1.1 Flash', credentialId: 'c' }),
      ctx(omni),
    );
    expect(omni.calls[0]!.body).toMatchObject({ prompt: withSafety(`${ORIGINALITY_HINT}Generate a video clip, not a still image: a red boat`) });
  });

  it('steers an Omni model toward video, since it reads a plain prompt as a still image', async () => {
    const http = gatewayFake(videoRoutes({ wrapper: 'flow' }));
    const input = flowImageToVideoTool.inputSchema.parse({
      image: { artifactId: 'art-src' },
      prompt: 'the fabric moves in the wind',
      model: 'Omni 1.1 Flash',
      credentialId: 'c',
    });
    const returned = await flowImageToVideoTool.execute(input, ctx(http));

    expect(http.calls[0]!.body).toMatchObject({
      prompt: withSafety(`${ORIGINALITY_HINT}Animate this image into a video: the fabric moves in the wind`),
    });
    // The stored/returned prompt stays exactly what was typed — only the
    // wire request gets the steering prefix.
    const { output } = unwrapToolResult(returned);
    expect(output).toMatchObject({ prompt: 'the fabric moves in the wind' });
  });

  it('does not double up when the prompt already says video or animate', async () => {
    const http = gatewayFake(videoRoutes({ wrapper: 'flow' }));
    const input = flowImageToVideoTool.inputSchema.parse({
      image: { artifactId: 'art-src' },
      prompt: 'animate this fish swimming slowly',
      model: 'Omni 1.1 Flash',
      credentialId: 'c',
    });
    await flowImageToVideoTool.execute(input, ctx(http));

    expect(http.calls[0]!.body).toMatchObject({ prompt: withSafety(`${ORIGINALITY_HINT}animate this fish swimming slowly`) });
  });

  it('refuses an image over the gateway\'s 32 MB cap before encoding it', async () => {
    const http = gatewayFake(videoRoutes());
    const destroy = vi.fn();
    const context = ctx(http, {
      readArtifact: vi.fn(async () => ({
        id: 'art-src',
        filename: 'huge.png',
        mimeType: 'image/png',
        bytes: 40 * 1024 * 1024,
        kind: 'IMAGE' as const,
        stream: { destroy } as unknown as Readable,
      })) as unknown as ToolContext['readArtifact'],
    });

    await expect(
      flowImageToVideoTool.execute(
        flowImageToVideoTool.inputSchema.parse({ image: 'art-src', prompt: 'x', credentialId: 'c' }),
        context,
      ),
    ).rejects.toThrow(/32 MB/);
    // The stream is closed rather than left open on the refusal path.
    expect(destroy).toHaveBeenCalled();
  });
});

describe('Qwen Image to Video', () => {
  it('sends the source image and prompt, nothing else', async () => {
    const http = gatewayFake(videoRoutes({ wrapper: 'qwen' }));
    const input = qwenImageToVideoTool.inputSchema.parse({
      image: { artifactId: 'art-src' },
      prompt: 'drift left',
      credentialId: 'c',
    });
    await qwenImageToVideoTool.execute(input, ctx(http));

    const body = http.calls[0]!.body as { image: string; prompt: string };
    expect(body.prompt).toBe(withSafety(`${ORIGINALITY_HINT}drift left`));
    expect(body.image).toBe(`data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`);
  });
});

describe('Gemini video', () => {
  it('reads the assets Gemini nests under result, not the top level', async () => {
    const http = gatewayFake((url) => {
      if (url.endsWith('/gemini/v1/video')) {
        return { status: 202, body: { id: 'g-1', status: 'queued' } };
      }
      if (url.includes('/v1/video/g-1')) {
        return {
          status: 200,
          body: {
            id: 'g-1',
            status: 'completed',
            result: { text: 'here you go', assets: [{ kind: 'video', url: '/files/g.mp4' }] },
          },
        };
      }
      return { status: 200, stream: true };
    });

    const returned = await geminiTextToVideoTool.execute(
      geminiTextToVideoTool.inputSchema.parse({ prompt: 'a hummingbird', credentialId: 'c' }),
      ctx(http),
    );
    const { output } = unwrapToolResult(returned);
    expect(output).toMatchObject({ success: true, artifactId: 'art-video' });
    expect(http.calls[0]!.body).toEqual({ prompt: withSafety(`${ORIGINALITY_HINT}a hummingbird`), model: 'gemini-3-video' });
    expect(http.calls.at(-1)!.url).toBe('http://gateway.lan:8000/gemini/files/g.mp4');
  });
});
