import { Readable } from 'node:stream';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { type ToolContext, noCheckpoint } from '@homelab/tool-sdk';
import { unwrapToolResult } from '@homelab/shared';
import { characterTool, characterScope } from './character.js';
import { ORIGINALITY_HINT } from './common.js';

/**
 * The character sheet: drawn once per series, remembered, and handed back on
 * every later run without a gateway call (ADR 0035). What matters is what is
 * *not* done — a memory hit spends nothing — and that the sheet is kept out
 * of the Bin, since nothing downstream of it reaches a review.
 */

beforeAll(() => {
  process.env['APIWRAPPER_FLOW_PACING_MS'] = '0';
});

const CAST = 'Pip: a tiny girl with pearl hair clips and a pink dress.';

function gatewayFake() {
  const calls: { url: string; method: string; body: Record<string, unknown> }[] = [];
  const request = vi.fn(async (url: string, init: Record<string, unknown> = {}) => {
    const method = (init['method'] as string) ?? 'GET';
    const body = init['body'] ? JSON.parse(init['body'] as string) : undefined;
    calls.push({ url, method, body: (body ?? {}) as Record<string, unknown> });
    if (url.endsWith('/gemini/v1/image')) {
      return { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, url, redirects: [], durationMs: 1, body: Buffer.from(JSON.stringify({ model: 'gemini-pro', assets: [{ kind: 'image', url: '/files/sheet.png' }] })) };
    }
    if (url.includes('/files/')) {
      return { status: 200, statusText: 'OK', headers: { 'content-type': 'image/png' }, url, redirects: [], durationMs: 1, stream: Readable.from([Buffer.from('bytes')]) };
    }
    throw new Error(`unexpected call: ${url}`);
  });
  return { request, calls };
}

function ctx(http: { request: unknown }, over: Partial<ToolContext> = {}): ToolContext {
  const rows: { value: Record<string, unknown> }[] = [];
  return {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    http,
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    assignedCredentialId: null,
    checkpoint: noCheckpoint(),
    credentials: { get: vi.fn(async () => ({ baseUrl: 'http://gateway.lan:8000', apiKey: 'k' })) },
    reportProgress: vi.fn(async () => undefined),
    saveArtifact: vi.fn(async (_data: unknown, options: { filename: string; kind: string }) => ({
      id: 'art-sheet',
      filename: options.filename,
      kind: options.kind,
      mimeType: 'image/png',
      bytes: 5,
    })),
    readArtifact: vi.fn(async (id: string) => ({ id, filename: `${id}.png`, mimeType: 'image/png', bytes: 5, kind: 'IMAGE', stream: Readable.from([Buffer.from('ref-bytes')]) })),
    memory: {
      recent: vi.fn(async (_scope: string, limit: number) => rows.slice(-limit).map((row) => ({ ...row, createdAt: new Date().toISOString() }))),
      append: vi.fn(async (_scope: string, value: Record<string, unknown>) => {
        rows.push({ value });
      }),
    },
    ...over,
  } as unknown as ToolContext;
}

describe('a sheet built from a picture', () => {
  const reference = `data:image/png;base64,${Buffer.from('ref-bytes').toString('base64')}`;

  it('sends the picture and leads with "keep this character", and names the sheet after the character', async () => {
    const http = gatewayFake();
    const context = ctx(http);
    const input = characterTool.inputSchema.parse({ name: 'Pip', series: 'Shiny Miniature', cast: CAST, image: 'art-ref', credentialId: 'cred-1' });
    const { output } = unwrapToolResult(await characterTool.execute(input, context));

    const body = http.calls.find((call) => call.url.endsWith('/gemini/v1/image'))!.body as { prompt: string; image?: string };
    expect(body.image).toBe(reference);
    expect(body.prompt).toMatch(/Keep the character exactly as it is/i);
    expect(body.prompt).toMatch(/do not replace it with a different character/i);
    expect(body.prompt).toContain(CAST);
    // It forbids a redesign rather than asking for one: the picture the
    // operator chose *is* the character.
    expect(body.prompt).toMatch(/Do not redesign it/i);
    expect(body.prompt).not.toMatch(/Redesign every character/i);

    expect(output.name).toBe('Pip');
    const saved = (context.saveArtifact as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { filename: string; metadata: Record<string, unknown> };
    expect(saved.filename).toMatch(/^pip-sheet-v1/);
    expect(saved.metadata['builtFrom']).toBe('art-ref');
    expect(saved.metadata['character']).toBe('Pip');
    expect(context.memory.append).toHaveBeenCalledWith(characterScope('Shiny Miniature'), expect.objectContaining({ sourceArtifactId: 'art-ref' }));
  });

  it('reuses it while the picture is the same, and builds a new version when the picture changes', async () => {
    const http = gatewayFake();
    const context = ctx(http);
    const withRef = characterTool.inputSchema.parse({ series: 'Shiny Miniature', cast: CAST, image: 'art-ref', credentialId: 'cred-1' });
    expect(unwrapToolResult(await characterTool.execute(withRef, context)).output.version).toBe(1);
    expect(unwrapToolResult(await characterTool.execute(withRef, context)).output.reused).toBe(true);

    // A different picture is a different character.
    const other = characterTool.inputSchema.parse({ series: 'Shiny Miniature', cast: CAST, image: 'art-other', credentialId: 'cred-1' });
    expect(unwrapToolResult(await characterTool.execute(other, context)).output.version).toBe(2);
    // And taking the picture away redraws from the description alone.
    const none = characterTool.inputSchema.parse({ series: 'Shiny Miniature', cast: CAST, credentialId: 'cred-1' });
    const plain = unwrapToolResult(await characterTool.execute(none, context)).output;
    expect(plain.version).toBe(3);
    const last = http.calls.filter((call) => call.url.endsWith('/gemini/v1/image')).at(-1)!.body as { image?: string; prompt: string };
    expect(last.image).toBeUndefined();
    expect(last.prompt).toMatch(/for reference, on a plain/);
  });
});

describe('Character sheet', () => {
  it('draws the sheet from the cast through Gemini, keeps the file, and remembers it', async () => {
    const http = gatewayFake();
    const context = ctx(http);
    const input = characterTool.inputSchema.parse({ series: 'Shiny Miniature', cast: CAST, credentialId: 'cred-1' });
    const { output } = unwrapToolResult(await characterTool.execute(input, context));

    const draw = http.calls.find((call) => call.url.endsWith('/gemini/v1/image'))!;
    const body = draw.body as { prompt: string; model: string; image?: string };
    expect(body.model).toBe('gemini-pro');
    expect(body.image).toBeUndefined();
    expect(body.prompt.startsWith(ORIGINALITY_HINT)).toBe(true);
    expect(body.prompt).toContain(CAST);
    expect(body.prompt).toMatch(/for reference/i);
    expect(body.prompt).toMatch(/no text/i);

    // Kept: the sheet reaches no review or publisher, and the sweeper would
    // otherwise bin it ten minutes after the first run completed.
    const saved = (context.saveArtifact as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { metadata: Record<string, unknown>; kind: string };
    expect(saved.kind).toBe('IMAGE');
    expect(saved.metadata['kept']).toBe(true);
    expect(saved.metadata['character']).toBe('Shiny Miniature');

    expect(context.memory.append).toHaveBeenCalledWith(characterScope('Shiny Miniature'), expect.objectContaining({ artifactId: 'art-sheet', cast: CAST, version: 1, sourceArtifactId: null }));
    expect(output.name).toBe('Shiny Miniature');
    expect(output.sheet.artifactId).toBe('art-sheet');
    expect(output.cast).toBe(CAST);
    expect(output.reused).toBe(false);
    expect(output.version).toBe(1);
  });

  it('hands back the remembered sheet without a gateway call while the cast is unchanged', async () => {
    const http = gatewayFake();
    const context = ctx(http);
    const input = characterTool.inputSchema.parse({ series: 'Shiny Miniature', cast: CAST, credentialId: 'cred-1' });
    unwrapToolResult(await characterTool.execute(input, context));
    http.calls.length = 0;

    const { output } = unwrapToolResult(await characterTool.execute(input, context));
    expect(http.calls).toHaveLength(0);
    expect(output.reused).toBe(true);
    expect(output.sheet.artifactId).toBe('art-sheet');
    expect(output.version).toBe(1);
    // Read back, so a sheet the Bin took is noticed rather than bound blindly.
    expect(context.readArtifact).toHaveBeenCalledWith('art-sheet');
  });

  it('draws a new version when the cast changed, when asked to redesign, or when the file is gone', async () => {
    const http = gatewayFake();
    const context = ctx(http);
    const first = characterTool.inputSchema.parse({ series: 'Shiny Miniature', cast: CAST, credentialId: 'cred-1' });
    unwrapToolResult(await characterTool.execute(first, context));

    const changed = characterTool.inputSchema.parse({ series: 'Shiny Miniature', cast: `${CAST} She carries a silver spoon.`, credentialId: 'cred-1' });
    expect(unwrapToolResult(await characterTool.execute(changed, context)).output.version).toBe(2);

    const forced = characterTool.inputSchema.parse({ ...changed, redesign: true });
    expect(unwrapToolResult(await characterTool.execute(forced, context)).output.version).toBe(3);

    (context.readArtifact as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('gone'));
    const again = unwrapToolResult(await characterTool.execute(changed, context)).output;
    expect(again.version).toBe(4);
    expect(again.reused).toBe(false);
    expect(http.calls.filter((call) => call.url.endsWith('/gemini/v1/image'))).toHaveLength(4);
  });
});
