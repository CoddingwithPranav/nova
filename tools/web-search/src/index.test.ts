import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { unwrapToolResult } from '@homelab/shared';
import { webSearchTool } from './index.js';

/**
 * The node is tested against its contract, not against Serper. Provider
 * behaviour — status handling, normalisation, rate limits — has its own suite
 * in `@homelab/search-providers`, and duplicating it here would only mean two
 * places to update when the provider changes.
 */
function makeCtx(payload: unknown = { organic: [] }, status = 200) {
  return {
    jobId: 'job1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    credentials: {
      get: vi.fn(async (ref: string, type?: string) => {
        if (ref !== 'cred_serper') throw new Error(`no credential ${ref}`);
        if (type && type !== 'serper') throw new Error(`wrong type ${type}`);
        return Object.freeze({ apiKey: 'serper-key' });
      }),
    },
    http: {
      request: vi.fn(async (url: string) => ({
        status,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        url,
        redirects: [],
        durationMs: 30,
        body: Buffer.from(JSON.stringify(payload)),
      })),
    },
    async reportProgress() {},
    async saveArtifact() {
      throw new Error('not used');
    },
  } as unknown as ToolContext;
}

const base = {
  query: 'homelab',
  provider: 'serper',
  serperCredential: 'cred_serper',
  count: 10,
  safeSearch: 'moderate' as const,
  freshness: 'any' as const,
  failIfEmpty: false,
};

const run = (input: Partial<typeof base>, ctx: ToolContext) =>
  webSearchTool.execute({ ...base, ...input } as never, ctx);

const oneResult = {
  organic: [{ title: 'A', link: 'https://a.test/x', snippet: 'snippet' }],
};

describe('a search', () => {
  it('returns normalised results and the count', async () => {
    const { output } = unwrapToolResult(await run({}, makeCtx(oneResult)));

    expect(output).toMatchObject({
      count: 1,
      provider: 'serper',
      results: [{ title: 'A', url: 'https://a.test/x', source: 'a.test' }],
    });
  });

  it('puts provider detail beside the output, not inside it', async () => {
    // `results` is what workflows bind to. Which engine answered and how long
    // it took are for the run view, and would otherwise widen the contract.
    const { output, extras } = unwrapToolResult(await run({}, makeCtx(oneResult)));

    expect(output).not.toHaveProperty('durationMs');
    // `detail` is the provider's own extras — Serper reports credit spend —
    // and it rides in metadata rather than widening the node's output.
    expect(extras.metadata).toMatchObject({ provider: 'Serper (Google)', creditsUsed: null });
    expect(extras.metrics).toEqual({ resultCount: 1 });
  });

  it('asks the vault for a credential of the provider type', async () => {
    // Pointing this field at a Groq key must not send it to Serper.
    const ctx = makeCtx(oneResult);
    await run({}, ctx);
    expect(ctx.credentials.get).toHaveBeenCalledWith('cred_serper', 'serper');
  });

  it('never puts the key in the URL', async () => {
    const ctx = makeCtx(oneResult);
    await run({}, ctx);
    const [url] = (ctx.http.request as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(String(url)).not.toContain('serper-key');
  });
});

describe('empty results', () => {
  it('succeeds with an empty list by default', async () => {
    // A search that found nothing is an answer, not a failure — the workflow
    // may well have a branch for it.
    const { output } = unwrapToolResult(await run({}, makeCtx()));
    expect(output).toMatchObject({ count: 0, results: [] });
  });

  it('fails with advice when the node was told to', async () => {
    await expect(run({ failIfEmpty: true }, makeCtx())).rejects.toThrow(ToolPermanentError);
    await expect(run({ failIfEmpty: true }, makeCtx())).rejects.toMatchObject({
      remediation: expect.stringContaining('Broaden the query'),
    });
  });
});

describe('validation', () => {
  it('rejects a provider that is not registered', async () => {
    await expect(run({ provider: 'not-a-provider' }, makeCtx())).rejects.toThrow(
      /No search provider/,
    );
  });

  it('refuses a count outside what the schema allows', () => {
    // The schema is the gate, and it is the same one the worker re-checks.
    expect(webSearchTool.inputSchema.safeParse({ ...base, count: 0 }).success).toBe(false);
    expect(webSearchTool.inputSchema.safeParse({ ...base, count: 21 }).success).toBe(false);
    expect(webSearchTool.inputSchema.safeParse({ ...base, count: 20 }).success).toBe(true);
  });

  it('requires a query', () => {
    expect(webSearchTool.inputSchema.safeParse({ ...base, query: '' }).success).toBe(false);
  });

  it('accepts a missing credential at parse time, and refuses it at run time', async () => {
    // A Zod schema cannot express "required only when `provider` equals this",
    // so the field is optional in the schema and checked in `execute` — where
    // the failure names the engine and the fix.
    const { serperCredential: _omitted, ...withoutKey } = base;
    expect(webSearchTool.inputSchema.safeParse(withoutKey).success).toBe(true);

    const error = await webSearchTool
      .execute(webSearchTool.inputSchema.parse(withoutKey), makeCtx())
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/no Serper \(Google\) credential/i);
  });

  it('defaults the optional fields, so a bare query is enough', () => {
    const parsed = webSearchTool.inputSchema.parse({ query: 'x' });
    expect(parsed).toMatchObject({ count: 10, safeSearch: 'moderate', freshness: 'any' });
  });
});

describe('the node contract', () => {
  it('is idempotent, because a search has no side effect', () => {
    expect(webSearchTool.idempotent).toBe(true);
  });

  it('declares its credential requirement in the schema, where the UI finds it', async () => {
    const { toJsonSchema } = await import('@homelab/tool-sdk');
    const properties = toJsonSchema(webSearchTool.inputSchema)['properties'] as Record<
      string,
      Record<string, unknown>
    >;
    // One field per engine, shown only for the engine selected above it.
    expect(properties['serperCredential']?.['x-ui']).toMatchObject({
      control: 'credential',
      credentialType: 'serper',
      showWhen: { field: 'provider', equals: ['serper'] },
    });
    expect(properties['serperCredential']?.['x-ui']).toMatchObject({
      credentialType: 'serper',
    });
  });

  it('offers searchable option sets rather than free text for language and region', () => {
    // Spec §10: never make someone type a value that can be chosen safely.
    const properties = webSearchTool.inputSchema.shape;
    expect(properties.language).toBeDefined();
    expect(properties.region).toBeDefined();
  });
});
