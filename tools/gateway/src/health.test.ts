import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { unwrapToolResult } from '@homelab/shared';
import { healthTool } from './health.js';

/** `/health` plus the account rosters, as the gateway shapes them. */
function gateway(
  overrides: { flowReady?: boolean; qwenSignedOut?: boolean; credits?: number | null; creditsTimeOut?: boolean } = {},
) {
  const request = vi.fn(async (url: string) => {
    let body: unknown;
    if (url.endsWith('/health')) {
      body = {
        status: 'ok',
        services: ['gemini', 'chatgpt', 'flow', 'qwen'],
        providers: {
          gemini: { ready: true, signed_out: false, accounts: [{ account: 'g1', ready: true }] },
          chatgpt: { ready: true, signed_out: false, accounts: [{ account: 'c1', ready: true }] },
          qwen: overrides.qwenSignedOut ?? true
            ? { ready: false, signed_out: true, detail: 'No signed-in Qwen session was found in Firefox.' }
            : { ready: true, signed_out: false, accounts: [{ account: 'q1', ready: true }] },
        },
      };
    } else if (url.includes('/gemini/v1/accounts')) {
      body = { accounts: [{ id: 'g1', ready: true }, { id: 'g2', ready: true, cooling: false }], primary: 'g1' };
    } else if (url.includes('/chatgpt/v1/accounts')) {
      body = { accounts: [{ id: 'c1', ready: true }] };
    } else if (url.includes('/flow/v1/limits')) {
      body = { accounts: [{ account: 'f1', used: 0, limit: 2, remaining: 2, state: 'ready', usable: overrides.flowReady ?? true }] };
    } else if (url.includes('/flow/v1/accounts')) {
      // The credit scrape, which through a Cloudflare tunnel is a 524.
      if (overrides.creditsTimeOut) {
        return { status: 524, statusText: '', headers: {}, url, redirects: [], durationMs: 120_000, body: Buffer.from('origin timed out') };
      }
      body = {
        accounts: [{ id: 'f1', ready: overrides.flowReady ?? true, credits: overrides.credits ?? 120 }],
        total_credits: overrides.credits ?? 120,
        credits_complete: true,
      };
    } else if (url.includes('/qwen/v1/accounts')) {
      return { status: 401, statusText: '', headers: {}, url, redirects: [], durationMs: 1, body: Buffer.from(JSON.stringify({ detail: 'signed out', code: 'signed_out' })) };
    } else {
      throw new Error(`unexpected ${url}`);
    }
    return { status: 200, statusText: '', headers: {}, url, redirects: [], durationMs: 1, body: Buffer.from(JSON.stringify(body)) };
  });
  return { request };
}

function ctx(http: unknown): ToolContext {
  return {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    http,
    signal: new AbortController().signal,
    assignedCredentialId: 'cred-1',
    credentials: { get: vi.fn(async () => ({ baseUrl: 'http://gw:8000', apiKey: 'k' })) },
    reportProgress: vi.fn(async () => undefined),
  } as unknown as ToolContext;
}

describe('apiwrapper.health', () => {
  it('reports every provider and its usable accounts, without scraping Flow credits', async () => {
    const input = healthTool.inputSchema.parse({});
    const http = gateway();
    const { output, extras } = unwrapToolResult(await healthTool.execute(input, ctx(http)));
    expect(output).toMatchObject({
      ok: true,
      flowCredits: null,
      providers: {
        gemini: { usable: 2, signedOut: false },
        qwen: { signedOut: true, usable: 0 },
        flow: { usable: 1 },
      },
    });
    expect((output as { summary: string }).summary).toMatch(/Gemini: 2 ready · Flow: 1 ready/);
    expect((output as { summary: string }).summary).toMatch(/Qwen: signed out/);
    expect(extras.metadata).toMatchObject({ provider: 'gateway' });
    expect(http.request.mock.calls.map(([url]) => url)).not.toContain('http://gw:8000/flow/v1/accounts');
  });

  it('reads Flow credits when the workflow sets a minimum', async () => {
    const input = healthTool.inputSchema.parse({ minimumFlowCredits: 100 });
    const { output } = unwrapToolResult(await healthTool.execute(input, ctx(gateway())));
    expect(output).toMatchObject({ ok: true, flowCredits: 120 });
    expect((output as { summary: string }).summary).toMatch(/Flow: 1 ready \(120 credits\)/);
  });

  it('passes a Flow requirement when the credit scrape would have timed out', async () => {
    // The cartoon run failed here three times: `/flow/v1/accounts` answered
    // 524 through the tunnel while `/flow/v1/limits` had all three ready.
    const input = healthTool.inputSchema.parse({ require: ['gemini', 'flow'] });
    await expect(healthTool.execute(input, ctx(gateway({ creditsTimeOut: true })))).resolves.toBeDefined();
  });

  it('fails a Flow requirement when no Flow account is usable', async () => {
    const input = healthTool.inputSchema.parse({ require: ['flow'] });
    await expect(healthTool.execute(input, ctx(gateway({ flowReady: false })))).rejects.toMatchObject({
      name: 'ToolPermanentError',
      message: expect.stringContaining('Flow'),
    });
  });

  it('passes when nothing is required, even with a provider signed out', async () => {
    const input = healthTool.inputSchema.parse({ require: ['gemini', 'flow'] });
    await expect(healthTool.execute(input, ctx(gateway()))).resolves.toBeDefined();
  });

  it('stops the run at the gate, naming the provider, when a required one is signed out', async () => {
    const input = healthTool.inputSchema.parse({ require: ['qwen'] });
    // Coded SIGNED_OUT, so the worker parks the run here until someone signs
    // in, rather than failing it (ADR 0028).
    await expect(healthTool.execute(input, ctx(gateway()))).rejects.toMatchObject({
      name: 'ToolPermanentError',
      code: 'SIGNED_OUT',
      message: expect.stringContaining('Qwen (signed out)'),
      remediation: expect.stringContaining('waits here'),
    });
  });

  it('fails when Flow has fewer credits than the workflow needs', async () => {
    const input = healthTool.inputSchema.parse({ minimumFlowCredits: 200 });
    await expect(healthTool.execute(input, ctx(gateway({ credits: 40 })))).rejects.toBeInstanceOf(
      ToolPermanentError,
    );
  });

  it('is transient when the gateway is down — it may be restarting', async () => {
    const http = { request: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) };
    const input = healthTool.inputSchema.parse({});
    await expect(healthTool.execute(input, ctx(http))).rejects.toMatchObject({ name: 'ToolTransientError' });
  });
});
