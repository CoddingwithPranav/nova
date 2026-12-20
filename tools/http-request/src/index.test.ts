import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  HttpBlockedError,
  HttpResponseTooLargeError,
  HttpTooManyRedirectsError,
  ToolPermanentError,
  ToolTransientError,
  type HttpResponse,
  type ToolContext,
} from '@homelab/tool-sdk';
import { isToolResult, unwrapToolResult } from '@homelab/shared';
import { httpRequestTool } from './index.js';

/**
 * A context that records what the tool asked for.
 *
 * The tool is tested against its *contract* with the worker — `ctx.http`,
 * `ctx.credentials`, `ctx.saveArtifact` — rather than against a live socket.
 * The client itself has its own integration suite against a real server.
 */
function makeCtx(overrides: Partial<ToolContext> = {}) {
  const saved: Array<{ data: unknown; options: Record<string, unknown> }> = [];
  const requested: Array<{ url: string; options: Record<string, unknown> }> = [];

  const ctx = {
    jobId: 'job1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    credentials: {
      get: vi.fn(async (ref: string) => {
        if (ref === 'cred_bearer') return Object.freeze({ token: 'sekrit-token' });
        if (ref === 'cred_basic') return Object.freeze({ username: 'u', password: 'p' });
        throw new Error(`no credential ${ref}`);
      }),
    },
    http: {
      request: vi.fn(async (url: string, options: Record<string, unknown>) => {
        requested.push({ url, options });
        return httpResponse({});
      }),
    },
    async reportProgress() {},
    async saveArtifact(data: unknown, options: Record<string, unknown>) {
      saved.push({ data, options });
      return {
        id: 'art_1',
        filename: String(options['filename']),
        kind: options['kind'] as never,
        mimeType: String(options['mimeType']),
        bytes: 2048,
      };
    },
    ...overrides,
  } as unknown as ToolContext;

  return { ctx, saved, requested };
}

function httpResponse(over: Partial<HttpResponse>): HttpResponse {
  // The tool always asks the client to stream, so the fake answers the way the
  // real client does: a stream, not a buffer.
  const base: HttpResponse = {
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
    url: 'https://api.test/thing',
    redirects: [],
    durationMs: 12,
    stream: Readable.from([Buffer.from('{"ok":true}')]),
  };
  if ('body' in over && over.body !== undefined) delete (base as Partial<HttpResponse>).stream;
  return { ...base, ...over };
}

/** The tool's own defaults, so a test supplies only what it is about. */
const base = {
  url: 'https://api.test/thing',
  method: 'GET' as const,
  headers: {},
  query: {},
  bodyType: 'none' as const,
  body: '',
  auth: 'none' as const,
  responseType: 'auto' as const,
  timeoutMs: 30_000,
  maxRedirects: 5,
  maxResponseBytes: 64 * 1024 * 1024,
  failOnError: false,
};

const run = (input: Partial<typeof base>, ctx: ToolContext) =>
  httpRequestTool.execute({ ...base, ...input } as never, ctx);

describe('a JSON response', () => {
  it('parses it and reports status, headers and duration beside it', async () => {
    const { ctx } = makeCtx();
    const returned = await run({}, ctx);

    expect(isToolResult(returned)).toBe(true);
    const { output, extras } = unwrapToolResult(returned);

    expect(output).toMatchObject({ status: 200, ok: true, json: { ok: true } });
    // Status and timing are execution detail, not bindable output — so they
    // live beside it rather than widening what downstream nodes depend on.
    expect(extras.metadata).toMatchObject({ status: 200, contentType: 'application/json' });
    expect(extras.metrics?.['durationMs']).toBe(12);
    // Measured from what was actually read. The response arrives as a stream,
    // so a byte count taken from `response.body` would always have been zero.
    expect(extras.metrics?.['responseBytes']).toBe(11);
  });

  it('fails permanently when a body claims JSON and is not', async () => {
    const { ctx } = makeCtx({
      http: {
        request: async () =>
          httpResponse({ body: Buffer.from('<html>gateway error</html>') }),
      } as never,
    });

    await expect(run({}, ctx)).rejects.toThrow(ToolPermanentError);
    // The remediation quotes what the server actually sent — "parse error"
    // alone leaves an operator with nowhere to go.
    await expect(run({}, ctx)).rejects.toThrow(/declared application\/json/);
  });
});

describe('a text response', () => {
  it('returns text and does not try to parse it', async () => {
    const { ctx } = makeCtx({
      http: {
        request: async () =>
          httpResponse({ headers: { 'content-type': 'text/csv' }, body: Buffer.from('a,b\n1,2') }),
      } as never,
    });

    const { output } = unwrapToolResult(await run({}, ctx));
    expect(output).toMatchObject({ text: 'a,b\n1,2' });
    expect((output as { json?: unknown }).json).toBeUndefined();
  });
});

describe('a binary response', () => {
  it('streams it into storage and returns a file reference', async () => {
    const { ctx, saved } = makeCtx({
      http: {
        request: async () =>
          httpResponse({
            headers: { 'content-type': 'application/pdf' },
            url: 'https://api.test/files/report.pdf',
            body: undefined,
            stream: Readable.from([Buffer.alloc(2048)]),
          }),
      } as never,
    });

    const { output } = unwrapToolResult(await run({ responseType: 'binary' }, ctx));

    // The stream reaches saveArtifact untouched: nothing was collected here,
    // which is what lets a response be larger than the worker's heap.
    expect(saved[0]?.data).toBeInstanceOf(Readable);
    expect(saved[0]?.options).toMatchObject({ filename: 'report.pdf', kind: 'OTHER' });
    expect(output).toMatchObject({
      file: { type: 'file', artifactId: 'art_1', mimeType: 'application/pdf', size: 2048 },
    });
  });

  it('passes the size cap down, so storage enforces it too', async () => {
    const { ctx, saved } = makeCtx({
      http: {
        request: async () =>
          httpResponse({
            headers: { 'content-type': 'image/png' },
            body: undefined,
            stream: Readable.from([Buffer.alloc(16)]),
          }),
      } as never,
    });

    await run({ responseType: 'binary', maxResponseBytes: 4096 }, ctx);
    expect(saved[0]?.options['maxBytes']).toBe(4096);
  });

  it('detects binary automatically from the content type', async () => {
    const { ctx, saved } = makeCtx({
      http: {
        request: async () =>
          httpResponse({
            headers: { 'content-type': 'image/png' },
            body: undefined,
            stream: Readable.from([Buffer.alloc(64)]),
          }),
      } as never,
    });

    const { output } = unwrapToolResult(await run({}, ctx));
    expect((output as { file?: unknown }).file).toBeDefined();
    // Reached storage as a stream even though the caller said "auto": the
    // type is only knowable from the response, so buffering first would put
    // a large download in the heap before anyone could decide otherwise.
    expect(saved[0]?.data).toBeInstanceOf(Readable);
  });

  it('always asks the client to stream, whatever the caller chose', async () => {
    const { ctx, requested } = makeCtx();
    await run({ responseType: 'auto' }, ctx);
    expect(requested[0]?.options['stream']).toBe(true);
  });
});

describe('authentication', () => {
  it('sends a bearer token from the vault, never from the graph', async () => {
    const { ctx, requested } = makeCtx();
    await run({ auth: 'bearer', bearerCredential: 'cred_bearer' } as never, ctx);

    expect(
      (requested[0]?.options['headers'] as Record<string, string>)['authorization'],
    ).toBe('Bearer sekrit-token');
  });

  it('encodes basic auth', async () => {
    const { ctx, requested } = makeCtx();
    await run({ auth: 'basic', basicCredential: 'cred_basic' } as never, ctx);

    expect(
      (requested[0]?.options['headers'] as Record<string, string>)['authorization'],
    ).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
  });

  it('asks the vault for the right credential type', async () => {
    // Pointing a bearer field at an SMTP credential must not send a mailbox
    // password to a third party.
    const { ctx } = makeCtx();
    await run({ auth: 'bearer', bearerCredential: 'cred_bearer' } as never, ctx);
    expect(ctx.credentials.get).toHaveBeenCalledWith('cred_bearer', 'http-bearer');
  });

  it('explains an auth mode with no credential chosen', async () => {
    const { ctx } = makeCtx();
    await expect(run({ auth: 'bearer' }, ctx)).rejects.toThrow(ToolPermanentError);
    await expect(run({ auth: 'bearer' }, ctx)).rejects.toThrow(/no credential is chosen/);
  });
});

describe('the request it builds', () => {
  it('merges query parameters without losing existing ones', async () => {
    const { ctx, requested } = makeCtx();
    await run({ url: 'https://api.test/x?a=1', query: { b: '2' } }, ctx);

    const url = new URL(requested[0]!.url);
    expect(url.searchParams.get('a')).toBe('1');
    expect(url.searchParams.get('b')).toBe('2');
  });

  it('sets a JSON content type when sending a JSON body', async () => {
    const { ctx, requested } = makeCtx();
    await run({ method: 'POST', bodyType: 'json', body: '{"a":1}' }, ctx);

    expect(requested[0]?.options['body']).toBe('{"a":1}');
    expect((requested[0]?.options['headers'] as Record<string, string>)['content-type']).toBe(
      'application/json',
    );
  });

  it('does not override a content type the caller set', async () => {
    const { ctx, requested } = makeCtx();
    await run(
      { method: 'POST', bodyType: 'json', body: '{}', headers: { 'Content-Type': 'application/vnd.api+json' } },
      ctx,
    );
    expect((requested[0]?.options['headers'] as Record<string, string>)['content-type']).toBe(
      'application/vnd.api+json',
    );
  });

  it('sends no body when the body type is none', async () => {
    const { ctx, requested } = makeCtx();
    await run({ method: 'POST', body: 'ignored' }, ctx);
    expect(requested[0]?.options['body']).toBeUndefined();
  });

  it('passes the caller signal through, which is how cancellation reaches it', async () => {
    const { ctx, requested } = makeCtx();
    await run({}, ctx);
    expect(requested[0]?.options['signal']).toBe(ctx.signal);
  });
});

describe('failures', () => {
  it('returns a 500 as an ordinary result by default', async () => {
    // The tool decides what a 500 means. Throwing would take that away.
    const { ctx } = makeCtx({
      http: {
        request: async () =>
          httpResponse({ status: 500, statusText: 'Server Error', headers: { 'content-type': 'text/plain' }, body: Buffer.from('boom') }),
      } as never,
    });

    const { output } = unwrapToolResult(await run({}, ctx));
    expect(output).toMatchObject({ status: 500, ok: false, text: 'boom' });
  });

  it('fails the node on an error status when asked to', async () => {
    const { ctx } = makeCtx({
      http: {
        request: async () => httpResponse({ status: 404, statusText: 'Not Found' }),
      } as never,
    });

    await expect(run({ failOnError: true }, ctx)).rejects.toThrow(ToolPermanentError);
  });

  it('points at the credential when the failure is a 401', async () => {
    const { ctx } = makeCtx({
      http: {
        request: async () => httpResponse({ status: 401, statusText: 'Unauthorized' }),
      } as never,
    });

    await expect(run({ failOnError: true }, ctx)).rejects.toMatchObject({
      remediation: expect.stringContaining('credential'),
    });
  });

  it('gives advice that matches the refusal, not one generic message', async () => {
    // Telling someone who wrote file:// to configure a host allowlist sends
    // them somewhere useless.
    const cases: Array<[HttpBlockedError, RegExp]> = [
      [new HttpBlockedError('the "file" scheme is not allowed', 'the "file" scheme is not allowed'), /http:\/\/ and https:\/\//],
      [new HttpBlockedError('creds', 'credentials in the URL are not allowed'), /Auth setting/],
      [new HttpBlockedError('loop', 'unreplayable-redirect'), /Max redirects/],
      [new HttpBlockedError('resolves to 10.0.0.1', 'private network'), /HTTP_ALLOWED_HOSTS/],
    ];

    for (const [thrown, expected] of cases) {
      const { ctx } = makeCtx({
        http: {
          request: async () => {
            throw thrown;
          },
        } as never,
      });
      await expect(run({}, ctx)).rejects.toMatchObject({
        remediation: expect.stringMatching(expected),
      });
    }
  });

  it('treats a blocked URL as permanent, and says how to allow it', async () => {
    // Retrying an SSRF refusal can only be refused identically.
    const { ctx } = makeCtx({
      http: {
        request: async () => {
          throw new HttpBlockedError('x resolves to 127.0.0.1, which is loopback', 'loopback');
        },
      } as never,
    });

    await expect(run({}, ctx)).rejects.toThrow(ToolPermanentError);
    await expect(run({}, ctx)).rejects.toMatchObject({
      remediation: expect.stringContaining('HTTP_ALLOWED_HOSTS'),
    });
  });

  it('treats an oversized response and a redirect loop as permanent', async () => {
    for (const error of [
      new HttpResponseTooLargeError(1024),
      new HttpTooManyRedirectsError(5),
    ]) {
      const { ctx } = makeCtx({
        http: {
          request: async () => {
            throw error;
          },
        } as never,
      });
      await expect(run({}, ctx)).rejects.toThrow(ToolPermanentError);
    }
  });

  it('treats a timeout and a connection failure as transient', async () => {
    // These are the failures a retry actually helps with.
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    for (const error of [timeout, new Error('ECONNRESET')]) {
      const { ctx } = makeCtx({
        http: {
          request: async () => {
            throw error;
          },
        } as never,
      });
      await expect(run({}, ctx)).rejects.toThrow(ToolTransientError);
    }
  });
});

describe('the node contract', () => {
  it('declares itself non-idempotent, so a POST is never auto-retried mid-flight', async () => {
    // The node cannot know whether a given call is safe to repeat, so it
    // declares the cautious answer.
    expect(httpRequestTool.idempotent).toBe(false);
  });

  it('reserves no machine resources, because a network wait is not one', () => {
    expect(httpRequestTool.resources).toBeUndefined();
  });

  it('is healthy without reaching anything', async () => {
    expect((await httpRequestTool.healthCheck()).status).toBe('HEALTHY');
  });
});
