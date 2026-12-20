import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { aiProvider } from '@homelab/ai-providers';
import { asText, defineChatNode } from './node.js';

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
        durationMs: 20,
        body: Buffer.from(
          JSON.stringify({
            model: 'glm-4.7',
            choices: [{ message: { content: 'An answer.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          }),
        ),
      })),
    },
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    credentials: { get: vi.fn(async () => ({ apiKey: 'k' })) },
    reportProgress: vi.fn(async () => undefined),
    saveArtifact: vi.fn(),
    readArtifact: vi.fn(),
    ...over,
  } as unknown as ToolContext;
}

/**
 * Cloudflare is the provider used to demonstrate refusal.
 *
 * It is the only one whose catalogue is genuinely mixed: a published list of
 * models needing the Workers Paid plan sits beside free-plan ones, so a single
 * provider can show a free model answering, a paid one refused, and an
 * unverified id refused even under `allowPaid`. Groq's free tier is
 * account-wide, which makes every one of its models free and none of them
 * useful for testing the rule.
 */
const cloudflare = defineChatNode(aiProvider('cloudflare')!);
const groq = defineChatNode(aiProvider('groq')!);

function input(over: Record<string, unknown> = {}) {
  return cloudflare.inputSchema.parse({
    apiKey: 'cred-1',
    model: '@cf/zai-org/glm-4.7-flash',
    prompt: 'Hi',
    ...over,
  });
}

function freeInput(over: Record<string, unknown> = {}) {
  return groq.inputSchema.parse({
    apiKey: 'cred-1',
    model: 'openai/gpt-oss-120b',
    prompt: 'Hi',
    ...over,
  });
}

describe('the generated chat node', () => {
  it('takes its id and credential type from the provider', () => {
    const manifest = resolveToolManifest(cloudflare);
    expect(manifest.id).toBe('ai.cloudflare');
    expect(JSON.stringify(manifest.inputSchema)).toContain('"credentialType":"cloudflare"');
  });

  it('scopes its model dropdown to the credential chosen above it', () => {
    // A model list is a property of an account, not of the tool.
    const schema = JSON.stringify(resolveToolManifest(cloudflare).inputSchema);
    expect(schema).toContain('"optionsSource":"cloudflare-models"');
    expect(schema).toContain('"optionsParams":{"credentialId":"apiKey"}');
  });

  it('offers an image field only where the provider can see', () => {
    // Built from a provider whose capabilities are stated here rather than
    // read off a real vendor: the factory's rule is what is under test, and
    // pinning it to whichever provider happens to have vision today makes the
    // test fail the next time a catalogue changes.
    const seeing = aiProvider('groq')!;
    const properties = (provider: typeof seeing) =>
      Object.keys(
        (resolveToolManifest(defineChatNode(provider)).inputSchema as { properties: object })
          .properties,
      );

    const vision = properties({
      ...seeing,
      id: 'seeing',
      capabilities: { ...seeing.capabilities, vision: true },
    });
    const blind = properties(seeing);

    expect(vision).toContain('images');
    expect(blind).not.toContain('images');
  });

  it('defaults to refusing paid models', () => {
    expect(input().allowPaid).toBe(false);
  });
});

describe('tier enforcement', () => {
  it('answers with a free model', async () => {
    const result = await groq.execute(freeInput(), ctx());
    expect(result).toMatchObject({ output: { text: 'An answer.', provider: 'groq' } });
  });

  it('refuses a paid model unless the operator opted in', async () => {
    // The dropdown is a courtesy; this is the guarantee. A graph can be
    // imported, hand-edited, or written by an agent.
    const error = await cloudflare
      .execute(input({ model: '@cf/zai-org/glm-5.3-flash' }), ctx())
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as Error).message).toMatch(/paid/i);
    expect((error as ToolPermanentError).remediation).toMatch(/Permit a model that is not free/);
  });

  it('runs a paid model once the operator has opted in', async () => {
    // "-flash" reads as the cheap variant and is not: Cloudflare lists this one
    // as needing Workers Paid, which is why the tier is a list and not a rule.
    const result = await cloudflare.execute(
      input({ model: '@cf/zai-org/glm-5.3-flash', allowPaid: true }),
      ctx(),
    );
    expect(result).toMatchObject({ metadata: { tier: 'paid' } });
  });

  it('refuses an unverified model even under allowPaid', async () => {
    // `unknown` is not "probably free". Guessing in that direction is the one
    // that produces a bill.
    const client = ctx({
      http: {
        request: vi.fn(async (url: string) => ({
          status: 200,
          statusText: 'OK',
          headers: {},
          url,
          redirects: [],
          durationMs: 5,
          // A model list that does not mention the requested model.
          body: Buffer.from(JSON.stringify({ data: [{ id: 'something-else' }] })),
        })),
      },
    } as Partial<ToolContext>);

    const error = await cloudflare
      .execute(input({ model: 'mystery-model', allowPaid: true }), client)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as Error).message).toMatch(/could not be verified/i);
  });

  it('records what actually answered beside what was asked for', async () => {
    // Providers substitute. Recording both is what makes "why did this cost
    // money" answerable afterwards.
    const result = (await groq.execute(freeInput(), ctx())) as {
      metadata: Record<string, unknown>;
      metrics: Record<string, number>;
    };
    expect(result.metadata).toMatchObject({
      requestedModel: 'openai/gpt-oss-120b',
      tier: 'free',
    });
    expect(result.metrics['inputTokens']).toBe(10);
    expect(result.metrics['outputTokens']).toBe(4);
  });
});

describe('asText', () => {
  it('passes a string through', () => {
    expect(asText('hello')).toBe('hello');
  });

  it('pretty-prints an upstream object rather than stringifying it', () => {
    // `String(value)` turns an array of search results into
    // "[object Object],[object Object]", which a model cannot read.
    expect(asText([{ title: 'a' }])).toContain('"title": "a"');
  });

  it('renders nothing for an absent value', () => {
    expect(asText(undefined)).toBe('');
    expect(asText(null)).toBe('');
  });
});
