import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '@homelab/tool-sdk';
import { gatewayHealth, suggestedLaneSlots } from './health.js';

const gateway = { baseUrl: 'http://gw:8000', apiKey: 'k' };

type Answer = { status: number; body: unknown } | Error;

function fake(answers: Record<string, () => Answer>) {
  const calls: string[] = [];
  const ctx = {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    signal: new AbortController().signal,
    reportProgress: vi.fn(async () => undefined),
    http: {
      request: vi.fn(async (url: string) => {
        const route = url.replace('http://gw:8000', '');
        calls.push(route);
        const answer = answers[route]?.() ?? { status: 404, body: { detail: 'no route' } };
        if (answer instanceof Error) throw answer;
        return {
          status: answer.status,
          statusText: '',
          headers: { 'content-type': 'application/json' },
          url,
          redirects: [],
          durationMs: 1,
          body: Buffer.from(JSON.stringify(answer.body)),
        };
      }),
    },
  } as unknown as ToolContext;
  return { ctx, calls };
}

// `/health` lists only the chat providers; Flow is known from its own routes.
const health = () => ({
  status: 200,
  body: {
    status: 'ok',
    services: ['gemini', 'flow'],
    providers: { gemini: { ready: true, accounts: [{ account: 'g1', ready: true }] } },
  },
});
const geminiRoster = () => ({ status: 200, body: { accounts: [{ id: 'g1', ready: true }] } });
const flowLimits = () => ({
  status: 200,
  body: {
    accounts: [
      { account: 'a', used: 0, limit: 2, remaining: 2, state: 'ready', usable: true },
      { account: 'b', used: 2, limit: 2, remaining: 0, state: 'resting', usable: true },
      { account: 'c', used: 0, limit: 2, remaining: 2, state: 'ready', usable: false },
    ],
  },
});
const flowAccounts = () => ({
  status: 200,
  body: { accounts: [{ id: 'a', ready: true, credits: 100 }], total_credits: 100, credits_complete: true },
});

describe('gatewayHealth', () => {
  it("reads Flow's readiness from /v1/limits and never scrapes credits unasked", async () => {
    // `/flow/v1/accounts` loads every account's project page in a browser to
    // read a balance — minutes, and past a tunnel's 120-second cut-off.
    const { ctx, calls } = fake({
      '/health': health,
      '/gemini/v1/accounts': geminiRoster,
      '/flow/v1/limits': flowLimits,
      '/flow/v1/accounts': () => {
        throw new Error('must not be read');
      },
    });
    const result = await gatewayHealth(ctx, gateway);
    expect(calls).not.toContain('/flow/v1/accounts');
    expect(result.providers.flow.known).toBe(true);
    expect(result.providers.flow.ready).toBe(true);
    // A resting account is still signed in: usable, just not this minute.
    expect(result.providers.flow.usable).toBe(2);
    expect(result.flowCredits).toBeNull();
  });

  it('reports Flow as not ready when no account is usable', async () => {
    const { ctx } = fake({
      '/health': health,
      '/gemini/v1/accounts': geminiRoster,
      '/flow/v1/limits': () => ({
        status: 200,
        body: { accounts: [{ account: 'a', used: 0, limit: 2, remaining: 2, state: 'ready', usable: false }] },
      }),
    });
    const result = await gatewayHealth(ctx, gateway);
    expect(result.providers.flow.known).toBe(true);
    expect(result.providers.flow.ready).toBe(false);
    expect(result.providers.flow.usable).toBe(0);
  });

  it('reads credits when asked, and a failed credit read leaves Flow known', async () => {
    const withCredits = fake({
      '/health': health,
      '/gemini/v1/accounts': geminiRoster,
      '/flow/v1/limits': flowLimits,
      '/flow/v1/accounts': flowAccounts,
    });
    const read = await gatewayHealth(withCredits.ctx, gateway, { flowCredits: true });
    expect(read.flowCredits).toBe(100);
    expect(read.providers.flow.usable).toBe(2);

    const timedOut = fake({
      '/health': health,
      '/gemini/v1/accounts': geminiRoster,
      '/flow/v1/limits': flowLimits,
      '/flow/v1/accounts': () => ({ status: 524, body: 'origin timed out' }),
    });
    const unread = await gatewayHealth(timedOut.ctx, gateway, { flowCredits: true });
    expect(unread.flowCredits).toBeNull();
    expect(unread.flowCreditsComplete).toBe(false);
    expect(unread.providers.flow.known).toBe(true);
    expect(unread.providers.flow.usable).toBe(2);
  });

  it('leaves Flow unknown when even /v1/limits cannot be read', async () => {
    const { ctx } = fake({
      '/health': health,
      '/gemini/v1/accounts': geminiRoster,
      '/flow/v1/limits': () => new Error('connect ECONNREFUSED'),
    });
    const result = await gatewayHealth(ctx, gateway);
    expect(result.providers.flow.known).toBe(false);
    expect(result.providers.flow.detail).toMatch(/roster not read/);
  });
});

describe('suggestedLaneSlots', () => {
  it('suggests one Flow slot per usable account, and skips a provider it could not read', async () => {
    const { ctx } = fake({
      '/health': health,
      '/gemini/v1/accounts': geminiRoster,
      '/flow/v1/limits': flowLimits,
      '/chatgpt/v1/accounts': () => new Error('connect ECONNREFUSED'),
    });
    const suggested = suggestedLaneSlots(await gatewayHealth(ctx, gateway));

    // Two of the three Flow accounts are usable; the resting one still counts,
    // the signed-out one does not. The gateway paces each account itself, so
    // one video in flight per account is exactly what it can use.
    expect(suggested.flow).toBe(2);
    expect(suggested.gemini).toBe(2);
    // An unread roster gets no suggestion rather than a zero that would close the lane.
    expect(suggested).not.toHaveProperty('chatgpt');
  });
});

describe('an expired session is not a ready account', () => {
  it('reads the detail, not the flag', async () => {
    const { sessionExpired } = await import('./health.js');
    // Nova, 2026-09-20: nineteen Gemini profiles, fifteen expired — and
    // eleven of those still said `ready: true`. The walk spent all four of
    // its attempts on dead profiles while four live ones sat unused.
    expect(sessionExpired('Gemini session unavailable: UNAUTHENTICATED - Session is not authenticated or cookies have expired')).toBe(true);
    expect(sessionExpired('UNAUTHENTICATED - cookies have expired. Please check your cookies.')).toBe(true);
    expect(sessionExpired(null)).toBe(false);
    expect(sessionExpired('')).toBe(false);
    // Not every detail is a dead session — a rest between batches is not one.
    expect(sessionExpired('resting until 12:40')).toBe(false);
    expect(sessionExpired('queued behind 2 renders')).toBe(false);
  });
});
