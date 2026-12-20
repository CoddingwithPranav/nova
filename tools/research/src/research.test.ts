import { describe, expect, it, vi } from 'vitest';
import {
  ToolPermanentError,
  ToolTransientError,
  resolveToolManifest,
  type ToolContext,
} from '@homelab/tool-sdk';
import { assertPublicUrl, isPrivateAddress } from './url-policy.js';
import { absolute, extractMetadata, urlMetadataTool } from './metadata.js';
import { webReaderTool } from './reader.js';
import { rssReadTool } from './rss.js';

function ctx(response: Partial<Record<string, unknown>> = {}, body = ''): ToolContext {
  return {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    http: {
      request: vi.fn(async (url: string) => ({
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'text/html' },
        url,
        redirects: [],
        durationMs: 25,
        body: Buffer.from(body),
        ...response,
      })),
    },
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    credentials: { get: vi.fn(async () => ({ apiKey: 'jina_x' })) },
    reportProgress: vi.fn(async () => undefined),
    saveArtifact: vi.fn(),
    readArtifact: vi.fn(),
    ...(response['ctx'] as object),
  } as unknown as ToolContext;
}

describe('isPrivateAddress', () => {
  it('catches every range the metadata endpoint hides in', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fd00::1',
      'fe80::1',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });

  it('catches the wrappers that reach a private address by another name', () => {
    // IPv4-mapped, 6to4 and NAT64 all resolve to somewhere private while
    // looking like an ordinary IPv6 literal.
    expect(isPrivateAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateAddress('::ffff:7f00:1')).toBe(true);
    expect(isPrivateAddress('2002:7f00:1::')).toBe(true);
    expect(isPrivateAddress('64:ff9b::a9fe:a9fe')).toBe(true);
  });

  it('lets a public address through', () => {
    expect(isPrivateAddress('93.184.216.34')).toBe(false);
    expect(isPrivateAddress('2606:2800:220:1::')).toBe(false);
    expect(isPrivateAddress('example.com')).toBe(false);
  });
});

describe('assertPublicUrl', () => {
  it('accepts an ordinary page', () => {
    expect(assertPublicUrl('https://example.com/a').hostname).toBe('example.com');
  });

  it('refuses a scheme that is not http', () => {
    expect(() => assertPublicUrl('file:///etc/passwd')).toThrow(ToolPermanentError);
  });

  it('refuses credentials in the URL', () => {
    // `https://evil.com@169.254.169.254/` reads as evil.com to a person.
    expect(() => assertPublicUrl('https://evil.com@169.254.169.254/')).toThrow(/credentials/i);
  });

  it('refuses localhost and a literal private address', () => {
    expect(() => assertPublicUrl('http://localhost:6380/')).toThrow(ToolPermanentError);
    expect(() => assertPublicUrl('http://169.254.169.254/latest/meta-data/')).toThrow(
      /private address/i,
    );
  });

  it('refuses a bracketed IPv6 loopback', () => {
    expect(() => assertPublicUrl('http://[::1]:8080/')).toThrow(ToolPermanentError);
  });
});

describe('Web Reader', () => {
  const payload = (over = {}) =>
    JSON.stringify({
      code: 200,
      data: {
        title: 'An Article',
        url: 'https://example.com/a',
        content: '# An Article\n\nBody text.',
        description: 'About things',
        ...over,
      },
    });

  const input = (over: Record<string, unknown> = {}) =>
    webReaderTool.inputSchema.parse({ url: 'https://example.com/a', ...over });

  it('reads the page through Jina and returns markdown', async () => {
    const context = ctx({}, payload());
    const result = (await webReaderTool.execute(input(), context)) as {
      output: { title: string; markdown: string; characters: number };
    };

    const [url, options] = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(url).toBe('https://r.jina.ai/https://example.com/a');
    expect(options.headers['x-return-format']).toBe('markdown');
    expect(result.output.title).toBe('An Article');
    expect(result.output.markdown).toContain('Body text.');
  });

  it('leaves markdown empty when another format was asked for', async () => {
    // A workflow bound to `markdown` must not silently receive HTML.
    const result = (await webReaderTool.execute(
      input({ format: 'html' }),
      ctx({}, payload()),
    )) as { output: { markdown: string; content: string } };
    expect(result.output.markdown).toBe('');
    expect(result.output.content).not.toBe('');
  });

  it('refuses to ask a third party to fetch a private address', async () => {
    // ctx.http guards the request to r.jina.ai, which is a public host. It
    // cannot guard the request Jina then makes on our behalf.
    const error = await webReaderTool
      .execute(input({ url: 'http://169.254.169.254/latest/meta-data/' }), ctx())
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as Error).message).toMatch(/private address/i);
  });

  it('works with no credential at all', async () => {
    const context = ctx({}, payload());
    await webReaderTool.execute(input(), context);
    expect(context.credentials.get).not.toHaveBeenCalled();
    const [, options] = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options.headers['authorization']).toBeUndefined();
  });

  it('sends the key when one is chosen', async () => {
    const context = ctx({}, payload());
    await webReaderTool.execute(input({ apiKey: 'cred-1' }), context);
    const [, options] = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options.headers['authorization']).toBe('Bearer jina_x');
  });

  it('reads an error Jina reports inside a 200 body', async () => {
    const error = await webReaderTool
      .execute(input(), ctx({}, JSON.stringify({ code: 451, message: 'Blocked' })))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as Error).message).toMatch(/legal/i);
  });

  it('suggests a key when the unkeyed tier is rate limited', async () => {
    const error = await webReaderTool
      .execute(input(), ctx({ status: 429 }, JSON.stringify({ message: 'slow down' })))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as ToolTransientError).remediation).toMatch(/free Jina key/);
  });

  it('explains an empty page rather than returning nothing', async () => {
    const error = await webReaderTool
      .execute(input(), ctx({}, payload({ content: '   ' })))
      .catch((caught: unknown) => caught);
    expect((error as ToolPermanentError).remediation).toMatch(/paywall|client-side/i);
  });
});

describe('URL Metadata', () => {
  const HTML = `<!doctype html><html><head>
    <title>Fallback title</title>
    <meta name="description" content="Fallback description">
    <meta property="og:title" content="OG title">
    <meta property="og:image" content="/og.png">
    <meta property="og:site_name" content="Example">
    <meta name="twitter:card" content="summary_large_image">
    <meta property="twitter:title" content="Twitter title">
    <meta property="article:published_time" content="2026-08-20T08:00:00Z">
    <meta name="author" content="Ada">
    <link rel="canonical" href="/canonical">
    <link rel="apple-touch-icon" href="/touch.png">
    <link rel="icon" href="/small.ico">
  </head><body></body></html>`;

  it('prefers the tags a page troubled to write', async () => {
    const meta = await extractMetadata(HTML, 'https://example.com/a');
    expect(meta.title).toBe('OG title');
    expect(meta.description).toBe('Fallback description');
    expect(meta.siteName).toBe('Example');
    expect(meta.author).toBe('Ada');
    expect(meta.publishedAt).toBe('2026-08-20T08:00:00.000Z');
  });

  it('resolves relative URLs against the page they came from', async () => {
    // A workflow handed "/og.png" has no way to turn it back into something
    // fetchable — the base is on the response, not on the value.
    const meta = await extractMetadata(HTML, 'https://example.com/a');
    expect(meta.image).toBe('https://example.com/og.png');
    expect(meta.canonicalUrl).toBe('https://example.com/canonical');
    expect(meta.favicon).toBe('https://example.com/touch.png');
  });

  it('reads twitter tags written as property= as well as name=', async () => {
    // About a third of pages use the wrong attribute; checking both is one
    // selector rather than a bug report a year later.
    expect((await extractMetadata(HTML, 'https://example.com/')).twitter.title).toBe(
      'Twitter title',
    );
  });

  it('falls back to the conventional favicon path', async () => {
    const meta = await extractMetadata('<html><head></head></html>', 'https://example.com/a');
    expect(meta.favicon).toBe('https://example.com/favicon.ico');
  });

  it('falls back to <title> when there is no card', async () => {
    const meta = await extractMetadata(
      '<html><head><title>Just a title</title></head></html>',
      'https://example.com/',
    );
    expect(meta.title).toBe('Just a title');
  });

  it('reads a real page through the guarded client', async () => {
    const context = ctx({}, HTML);
    const result = (await urlMetadataTool.execute(
      urlMetadataTool.inputSchema.parse({ url: 'https://example.com/a' }),
      context,
    )) as { output: { title: string; finalUrl: string } };
    expect(result.output.title).toBe('OG title');
  });

  it('refuses a URL that is not an HTML page', async () => {
    // Parsing a PDF's bytes as HTML returns an empty object that looks like a
    // successful read.
    const error = await urlMetadataTool
      .execute(
        urlMetadataTool.inputSchema.parse({ url: 'https://example.com/a.pdf' }),
        ctx({ headers: { 'content-type': 'application/pdf' } }, '%PDF-1.4'),
      )
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as Error).message).toMatch(/application\/pdf/);
  });

  it('caps what it will read, because metadata lives in the head', async () => {
    const context = ctx({}, HTML);
    await urlMetadataTool.execute(
      urlMetadataTool.inputSchema.parse({ url: 'https://example.com/a' }),
      context,
    );
    const [, options] = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options.maxResponseBytes).toBe(2 * 1024 * 1024);
  });
});

describe('absolute', () => {
  it('leaves an absolute URL alone and resolves a relative one', () => {
    expect(absolute('https://cdn.test/a.png', 'https://example.com/')).toBe(
      'https://cdn.test/a.png',
    );
    expect(absolute('../a.png', 'https://example.com/x/y')).toBe('https://example.com/a.png');
  });

  it('answers empty for nothing, and for nonsense', () => {
    expect(absolute('', 'https://example.com/')).toBe('');
    expect(absolute('http://', 'not a base')).toBe('');
  });
});

describe('RSS Reader node', () => {
  it('is idempotent and needs no credential', () => {
    const manifest = resolveToolManifest(rssReadTool);
    expect(manifest.idempotent).toBe(true);
    expect(JSON.stringify(manifest.inputSchema)).not.toContain('"control":"credential"');
  });

  it('says a feed that will not parse is permanent', async () => {
    // The same bytes will not parse differently on a retry, and three attempts
    // would spend three reservations proving it.
    const error = await rssReadTool
      .execute(
        rssReadTool.inputSchema.parse({ url: 'https://lab.test/feed' }),
        ctx({}, '<html>not a feed</html>'),
      )
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
  });

  it('asks for a feed content type, because publishers serve HTML otherwise', async () => {
    const context = ctx({ status: 500 }, '');
    await rssReadTool
      .execute(rssReadTool.inputSchema.parse({ url: 'https://lab.test/feed' }), context)
      .catch(() => undefined);
    const [, options] = (context.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(options.headers.accept).toMatch(/application\/rss\+xml/);
  });
});
