import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  ToolPermanentError,
  ToolTransientError,
  resolveToolManifest,
  type ToolContext,
} from '@homelab/tool-sdk';
import { buildMultipart } from './multipart.js';
import { speechToTextTool } from './stt.js';

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    http: {
      request: vi.fn(async (url: string) => ({
        status: 200,
        statusText: 'OK',
        headers: {},
        url,
        redirects: [],
        durationMs: 10,
        stream: Readable.from([Buffer.from('audio-bytes')]),
      })),
    },
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    credentials: { get: vi.fn(async () => ({ apiKey: 'gsk_x' })) },
    reportProgress: vi.fn(async () => undefined),
    saveArtifact: vi.fn(async () => ({
      id: 'art-1',
      filename: 'speech.mp3',
      kind: 'AUDIO' as const,
      mimeType: 'audio/mpeg',
      bytes: 2048,
    })),
    readArtifact: vi.fn(async () => ({
      id: 'art-src',
      filename: 'interview.m4a',
      mimeType: 'audio/mp4',
      bytes: 1024,
      kind: 'AUDIO' as const,
      stream: Readable.from([Buffer.from('source-audio')]),
    })),
    ...over,
  } as unknown as ToolContext;
}

describe('Speech to Text', () => {
  const transcript = {
    text: 'This is the transcript.',
    language: 'english',
    duration: 12.5,
    segments: [{ start: 0, end: 4.1, text: ' This is' }],
  };

  const input = (over: Record<string, unknown> = {}) =>
    speechToTextTool.inputSchema.parse({ apiKey: 'cred-1', file: { artifactId: 'art-src' }, ...over });

  function groq(payload: unknown, status = 200, headers: Record<string, string> = {}) {
    return ctx({
      http: {
        request: vi.fn(async (url: string) => ({
          status,
          statusText: 'OK',
          headers,
          url,
          redirects: [],
          durationMs: 900,
          body: Buffer.from(JSON.stringify(payload)),
        })),
      } as unknown as ToolContext['http'],
    });
  }

  it('is a separate node from the TTS one', () => {
    expect(resolveToolManifest(speechToTextTool).id).toBe('stt.transcribe');
  });

  it('returns text, language, duration and segments', async () => {
    const result = (await speechToTextTool.execute(input(), groq(transcript))) as {
      output: typeof transcript;
    };
    expect(result.output).toMatchObject({
      text: 'This is the transcript.',
      language: 'english',
      duration: 12.5,
    });
    expect(result.output.segments[0]).toEqual({ start: 0, end: 4.1, text: 'This is' });
  });

  it('streams the file rather than loading it into memory', async () => {
    const context = groq(transcript);
    await speechToTextTool.execute(input(), context);
    const [, options] = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options.body).toBeInstanceOf(Readable);
    expect(options.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
  });

  it('accepts a bare artifact id as well as a reference object', async () => {
    const result = await speechToTextTool.execute(input({ file: 'art-src' }), groq(transcript));
    expect(result).toBeDefined();
  });

  it('refuses an oversized file before uploading a byte of it', async () => {
    // The same failure discovered after several minutes of transfer is the
    // same failure, arriving much later and having cost bandwidth.
    const context = ctx({
      readArtifact: vi.fn(async () => ({
        id: 'big',
        filename: 'lecture.wav',
        mimeType: 'audio/wav',
        bytes: 80 * 1024 * 1024,
        kind: 'AUDIO' as const,
        stream: Readable.from([]),
      })),
    } as Partial<ToolContext>);

    const error = await speechToTextTool
      .execute(input(), context)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as ToolPermanentError).remediation).toMatch(/FFmpeg/);
    expect(context.http.request).not.toHaveBeenCalled();
  });

  it('reads the Retry-After Groq actually sends on a 429', async () => {
    const error = await speechToTextTool
      .execute(input(), groq({ error: { message: 'slow down' } }, 429, { 'retry-after': '30' }))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as Error).message).toMatch(/about 30s/);
  });

  it('treats a rejected key as permanent, not worth three attempts', async () => {
    const error = await speechToTextTool
      .execute(input(), groq({ error: { message: 'Invalid API Key' } }, 401))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
  });

  it('refuses something that is not a file reference', async () => {
    const error = await speechToTextTool
      .execute({ ...input(), file: { nothing: true } } as never, ctx())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
  });
});

describe('buildMultipart', () => {
  async function collect(stream: Readable): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }

  it('writes the fields, then the file, then the closing boundary', async () => {
    const body = buildMultipart(
      { model: 'whisper-large-v3-turbo', skipped: undefined },
      {
        field: 'file',
        filename: 'a.mp3',
        contentType: 'audio/mpeg',
        stream: Readable.from([Buffer.from('BYTES')]),
      },
    );
    const boundary = /boundary=(.+)$/.exec(body.contentType)![1]!;
    const text = await collect(body.stream);

    expect(text).toContain('name="model"');
    expect(text).toContain('whisper-large-v3-turbo');
    expect(text).not.toContain('skipped');
    expect(text).toContain('filename="a.mp3"');
    expect(text).toContain('BYTES');
    expect(text.trimEnd().endsWith(`--${boundary}--`)).toBe(true);
  });

  it('uses a fresh boundary each time', () => {
    // A boundary appearing in the payload truncates the upload silently.
    const one = buildMultipart({}, file());
    const two = buildMultipart({}, file());
    expect(one.contentType).not.toBe(two.contentType);

    function file() {
      return {
        field: 'file',
        filename: 'a',
        contentType: 'audio/mpeg',
        stream: Readable.from([]),
      };
    }
  });
});
