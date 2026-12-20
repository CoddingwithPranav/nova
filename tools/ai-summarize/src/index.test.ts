import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { unwrapToolResult } from '@homelab/shared';
import { aiSummarizeTool } from './index.js';

function makeCtx(payload: unknown = {
  model: 'openai/gpt-oss-120b',
  choices: [{ message: { content: 'The summary.' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 100, completion_tokens: 12 },
}) {
  const request = vi.fn(async (url: string) => ({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
    url,
    redirects: [],
    durationMs: 800,
    body: Buffer.from(JSON.stringify(payload)),
  }));

  return {
    ctx: {
      jobId: 'job1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      storage: {} as ToolContext['storage'],
      signal: new AbortController().signal,
      workflowRunId: null,
      nodeId: null,
      credentials: {
        get: vi.fn(async (ref: string, type?: string) => {
          if (type && type !== 'groq') throw new Error(`wrong type ${type}`);
          if (ref !== 'cred_groq') throw new Error('no credential');
          return Object.freeze({ apiKey: 'gsk_key' });
        }),
      },
      http: { request },
      async reportProgress() {},
      async saveArtifact() {
        throw new Error('not used');
      },
    } as unknown as ToolContext,
    request,
  };
}

const base = {
  text: 'A long document about home automation.',
  provider: 'groq',
  apiKey: 'cred_groq',
  model: 'openai/gpt-oss-120b',
  length: 'short' as const,
  style: 'paragraph' as const,
  temperature: 0.3,
  maxInputTokens: 60_000,
};

const run = (input: Partial<typeof base>, ctx: ToolContext) =>
  aiSummarizeTool.execute({ ...base, ...input } as never, ctx);

describe('summarising', () => {
  it('returns the summary with the model that produced it', async () => {
    const { ctx } = makeCtx();
    const { output } = unwrapToolResult(await run({}, ctx));

    expect(output).toMatchObject({
      summary: 'The summary.',
      truncated: false,
      model: 'openai/gpt-oss-120b',
      provider: 'groq',
    });
  });

  it('puts token usage and the model beside the output, not in it', async () => {
    // A workflow binds to `summary`. Token counts are for the run view, and
    // would otherwise become part of what downstream nodes may depend on.
    const { ctx } = makeCtx();
    const { output, extras } = unwrapToolResult(await run({}, ctx));

    expect(output).not.toHaveProperty('inputTokens');
    expect(extras.metrics).toMatchObject({ inputTokens: 100, outputTokens: 12 });
    expect(extras.metadata).toMatchObject({ provider: 'Groq', finishReason: 'stop' });
  });

  it('asks the vault for a credential of the provider type', async () => {
    const { ctx } = makeCtx();
    await run({}, ctx);
    expect(ctx.credentials.get).toHaveBeenCalledWith('cred_groq', 'groq');
  });

  it('trims the summary, since models add trailing whitespace', async () => {
    const { ctx } = makeCtx({
      choices: [{ message: { content: '\n\n  Trimmed.  \n' } }],
    });
    const { output } = unwrapToolResult(await run({}, ctx));
    expect((output as { summary: string }).summary).toBe('Trimmed.');
  });
});

describe('long input', () => {
  it('trims to the token budget and reports that it did', async () => {
    const { ctx, request } = makeCtx();
    const { output } = unwrapToolResult(
      await run({ text: 'word '.repeat(50_000), maxInputTokens: 1000 }, ctx),
    );

    expect((output as { truncated: boolean }).truncated).toBe(true);
    // The prompt must say so too, or the summary describes a document that
    // ends mid-thought as if that were the document.
    expect(String(request.mock.calls[0]?.[1]?.body)).toContain('truncated');
  });

  it('warns in the log when it trims, so a surprising summary is explicable', async () => {
    const { ctx } = makeCtx();
    await run({ text: 'word '.repeat(50_000), maxInputTokens: 1000 }, ctx);
    expect(ctx.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('trimmed'),
      expect.anything(),
    );
  });
});

describe('empty input', () => {
  it('fails rather than asking the model to summarise nothing', async () => {
    // A model handed an empty document invents one, and the invention is
    // invisible to everything downstream.
    const { ctx } = makeCtx();
    await expect(run({ text: '' }, ctx)).rejects.toThrow(ToolPermanentError);
    await expect(run({ text: '   \n ' }, ctx)).rejects.toThrow(/no text to summarise/);
  });

  it('points at binding the input, which is the usual cause', async () => {
    const { ctx } = makeCtx();
    await expect(run({ text: '' }, ctx)).rejects.toMatchObject({
      remediation: expect.stringContaining('upstream node'),
    });
  });
});

describe('validation', () => {
  it('rejects an unregistered provider', async () => {
    const { ctx } = makeCtx();
    await expect(run({ provider: 'nope' }, ctx)).rejects.toThrow(/No AI provider/);
  });

  it('holds temperature within range', () => {
    expect(aiSummarizeTool.inputSchema.safeParse({ ...base, temperature: 1.5 }).success).toBe(false);
    expect(aiSummarizeTool.inputSchema.safeParse({ ...base, temperature: -0.1 }).success).toBe(false);
    expect(aiSummarizeTool.inputSchema.safeParse({ ...base, temperature: 1 }).success).toBe(true);
  });

  it('requires a credential', () => {
    const { apiKey: _apiKey, ...withoutKey } = base;
    expect(aiSummarizeTool.inputSchema.safeParse(withoutKey).success).toBe(false);
  });

  it('defaults everything but the credential, so a bound text input is enough', () => {
    const parsed = aiSummarizeTool.inputSchema.parse({ apiKey: 'cred_groq' });
    expect(parsed).toMatchObject({ length: 'short', style: 'paragraph', temperature: 0.3 });
  });
});

describe('the node contract', () => {
  it('reserves no VRAM, because the model runs elsewhere', () => {
    // Declaring GPU here would make this node queue behind local work it does
    // not actually compete with.
    expect(aiSummarizeTool.resources).toBeUndefined();
  });

  it('is idempotent, so a transient provider failure is retried', () => {
    expect(aiSummarizeTool.idempotent).toBe(true);
  });
});

describe('accepting any upstream output', () => {
  it('passes a string through untouched', async () => {
    const { asText } = await import('./index.js');
    expect(asText('already text')).toBe('already text');
  });

  it('renders an array of search results as readable JSON', async () => {
    // The common wiring: a search node's `results` bound straight in.
    // `String(value)` would produce "[object Object],[object Object]".
    const { asText } = await import('./index.js');
    const rendered = asText([{ title: 'A', url: 'https://a.test' }]);

    expect(rendered).toContain('"title": "A"');
    expect(rendered).not.toContain('[object Object]');
  });

  it('renders numbers, booleans and nothing sensibly', async () => {
    const { asText } = await import('./index.js');
    expect(asText(42)).toBe('42');
    expect(asText(true)).toBe('true');
    expect(asText(null)).toBe('');
    expect(asText(undefined)).toBe('');
  });

  it('summarises a bound object without a conversion node in between', async () => {
    const { ctx, request } = makeCtx();
    await run({ text: { results: [{ title: 'Finding', snippet: 'Detail' }] } } as never, ctx);

    const body = String(request.mock.calls[0]?.[1]?.body);
    expect(body).toContain('Finding');
  });

  it('still refuses an empty value, whatever shape it arrived in', async () => {
    const { ctx } = makeCtx();
    await expect(run({ text: null } as never, ctx)).rejects.toThrow(/no text to summarise/);
    await expect(run({ text: '' } as never, ctx)).rejects.toThrow(/no text to summarise/);
  });
});
