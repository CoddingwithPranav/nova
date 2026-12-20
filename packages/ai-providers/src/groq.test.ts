import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, ToolTransientError, type HttpResponse } from '@homelab/tool-sdk';
import { groqProvider } from './groq.js';

function http(over: Partial<HttpResponse>) {
  const request = vi.fn(async (url: string) => ({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
    url,
    redirects: [],
    durationMs: 900,
    body: Buffer.from(
      JSON.stringify({
        model: 'openai/gpt-oss-120b',
        choices: [{ message: { content: 'A summary.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 },
      }),
    ),
    ...over,
  }));
  return { request };
}

const request = { model: 'openai/gpt-oss-120b', prompt: 'Summarise this', system: 'Be brief' };

describe('a completion', () => {
  it('returns the text, model and usage', async () => {
    const client = http({});
    const response = await groqProvider.complete(request, {
      http: client,
      credentials: { apiKey: 'gsk_x' },
    });

    expect(response).toMatchObject({
      text: 'A summary.',
      model: 'openai/gpt-oss-120b',
      provider: 'groq',
      finishReason: 'stop',
      usage: { inputTokens: 120, outputTokens: 18, totalTokens: 138 },
    });
  });

  it('sends the system prompt as its own message', async () => {
    // Every provider treats the system role differently from user text;
    // folding it into the prompt would change the model's behaviour.
    const client = http({});
    await groqProvider.complete(request, { http: client, credentials: { apiKey: 'gsk_x' } });

    const body = JSON.parse(String(client.request.mock.calls[0]?.[1]?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0]).toEqual({ role: 'system', content: 'Be brief' });
    expect(body.messages[1]).toMatchObject({ role: 'user' });
  });

  it('sends the key as a bearer header, never in the URL', async () => {
    const client = http({});
    await groqProvider.complete(request, { http: client, credentials: { apiKey: 'gsk_secret' } });

    expect(String(client.request.mock.calls[0]?.[0])).not.toContain('gsk_secret');
    expect(client.request.mock.calls[0]?.[1]?.headers?.['authorization']).toBe('Bearer gsk_secret');
  });

  it('omits optional settings rather than sending undefined', async () => {
    const client = http({});
    await groqProvider.complete(request, { http: client, credentials: { apiKey: 'k' } });
    const body = JSON.parse(String(client.request.mock.calls[0]?.[1]?.body)) as Record<
      string,
      unknown
    >;
    expect('temperature' in body).toBe(false);
    expect('max_completion_tokens' in body).toBe(false);
  });

  it('passes temperature and a token ceiling when given', async () => {
    const client = http({});
    await groqProvider.complete(
      { ...request, temperature: 0.2, maxOutputTokens: 500 },
      { http: client, credentials: { apiKey: 'k' } },
    );
    const body = JSON.parse(String(client.request.mock.calls[0]?.[1]?.body)) as Record<
      string,
      unknown
    >;
    expect(body['temperature']).toBe(0.2);
    expect(body['max_completion_tokens']).toBe(500);
  });

  it('copes with a response that reports no usage', async () => {
    const client = http({
      body: Buffer.from(JSON.stringify({ choices: [{ message: { content: 'x' } }] })),
    });
    const response = await groqProvider.complete(request, {
      http: client,
      credentials: { apiKey: 'k' },
    });
    expect(response.usage).toBeUndefined();
    expect(response.text).toBe('x');
  });
});

describe('failures', () => {
  const failing = (status: number, body: unknown = {}) =>
    http({ status, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) });

  it('treats a rejected key as permanent, pointing at Settings', async () => {
    await expect(
      groqProvider.complete(request, { http: failing(401), credentials: { apiKey: 'bad' } }),
    ).rejects.toThrow(ToolPermanentError);
    await expect(
      groqProvider.complete(request, { http: failing(403), credentials: { apiKey: 'bad' } }),
    ).rejects.toMatchObject({ remediation: expect.stringContaining('Settings') });
  });

  it('treats rate limiting and 5xx as transient', async () => {
    for (const status of [429, 500, 503]) {
      await expect(
        groqProvider.complete(request, { http: failing(status), credentials: { apiKey: 'k' } }),
      ).rejects.toThrow(ToolTransientError);
    }
  });

  it('surfaces the provider message on a 400, which is more useful than the status', async () => {
    await expect(
      groqProvider.complete(request, {
        http: failing(400, { error: { message: 'model `llama-2` has been decommissioned' } }),
        credentials: { apiKey: 'k' },
      }),
    ).rejects.toThrow(/decommissioned/);
  });

  it('points at the model dropdown when the problem is the model', async () => {
    await expect(
      groqProvider.complete(request, {
        http: failing(404, { error: { message: 'The model does not exist' } }),
        credentials: { apiKey: 'k' },
      }),
    ).rejects.toMatchObject({ remediation: expect.stringContaining('model') });
  });

  it('treats a non-JSON body as transient', async () => {
    await expect(
      groqProvider.complete(request, {
        http: failing(200, '<html>502 Bad Gateway</html>'),
        credentials: { apiKey: 'k' },
      }),
    ).rejects.toThrow(ToolTransientError);
  });

  it('treats an empty completion as transient rather than returning nothing', async () => {
    // Usually the content filter firing. Returning '' would hand every
    // downstream node an empty string with no explanation.
    await expect(
      groqProvider.complete(request, {
        http: failing(200, { choices: [{ message: { content: '   ' } }] }),
        credentials: { apiKey: 'k' },
      }),
    ).rejects.toThrow(ToolTransientError);
  });
});
