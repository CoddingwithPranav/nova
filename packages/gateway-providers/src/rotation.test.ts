import { errorCodeOf, FailureCode } from '@homelab/tool-sdk';
import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { withAccountFallback } from './rotation.js';
import { gatewayRequest } from './gateway.js';
import { classifyFailure, isProviderHiccup, parseFailure } from './errors.js';

const gateway = { baseUrl: 'http://gw:8000', apiKey: 'k' };

/** A gateway whose music route works on one account of three. */
function fake(answers: Record<string, (body: Record<string, unknown>) => { status: number; body: unknown }>) {
  const calls: { url: string; body: Record<string, unknown> | undefined }[] = [];
  const ctx = {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    signal: new AbortController().signal,
    reportProgress: vi.fn(async () => undefined),
    http: {
      request: vi.fn(async (url: string, init: { body?: string }) => {
        const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        calls.push({ url, body });
        const route = url.replace('http://gw:8000', '');
        const answer = answers[route]?.(body ?? {}) ?? { status: 404, body: { detail: 'no route' } };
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

const roster = () => ({ status: 200, body: { accounts: [{ id: 'a', ready: true }, { id: 'b', ready: true }, { id: 'c', ready: true, cooling: true }] } });
const hiccup422 = { status: 422, body: { detail: 'Gemini did not invoke its music generation tool. Gemini response: Something went wrong. Please try again.' } };
const hiccup200 = { status: 200, body: { text: 'Something went wrong while trying to generate the music. Please try again!', assets: [], account: 'a' } };
const track = (account: string) => ({ status: 200, body: { text: 'Here it is', assets: [{ kind: 'audio', url: '/files/t.mp3' }], account } });

function music(ctx: ToolContext) {
  return withAccountFallback(ctx, gateway, {
    wrapper: 'gemini',
    label: 'music',
    run: (account) =>
      gatewayRequest<{ text?: string; assets?: { kind: string }[]; account?: string }>(ctx, gateway, {
        wrapper: 'gemini',
        path: '/v1/music',
        body: { prompt: 'x', ...(account ? { account } : {}) },
      }),
    isHiccup: (response) => !(response.data.assets ?? []).some((a) => a.kind === 'audio') && isProviderHiccup(response.data.text ?? ''),
  });
}

describe('withAccountFallback on Flow', () => {
  it("walks Flow's /v1/limits roster, not the credit-scraping /v1/accounts", async () => {
    const { ctx, calls } = fake({
      '/flow/v1/limits': () => ({
        status: 200,
        body: {
          accounts: [
            { account: 'a', used: 0, limit: 2, remaining: 2, state: 'ready', usable: true },
            { account: 'b', used: 0, limit: 2, remaining: 2, state: 'ready', usable: false },
            { account: 'c', used: 0, limit: 2, remaining: 2, state: 'ready', usable: true },
          ],
        },
      }),
      '/flow/v1/image': (body) =>
        body['account'] === 'c'
          ? { status: 200, body: { data: [{ url: '/files/i.png' }], account: 'c' } }
          : { status: 503, body: { detail: 'Something went wrong. Please try again.', code: 'busy' } },
    });
    const { account } = await withAccountFallback(ctx, gateway, {
      wrapper: 'flow',
      label: 'image',
      run: (pin) =>
        gatewayRequest<{ account?: string }>(ctx, gateway, {
          wrapper: 'flow',
          path: '/v1/image',
          body: { prompt: 'x', ...(pin ? { account: pin } : {}) },
        }).then((response) => response.data),
      walkOn: (cause) => cause instanceof ToolTransientError,
    });
    expect(account).toBe('c');
    expect(calls.map((call) => call.url)).not.toContain('http://gw:8000/flow/v1/accounts');
    // `b` is not usable, so it is never pinned.
    expect(calls.some((call) => call.body?.['account'] === 'b')).toBe(false);
  });
});

describe('withAccountFallback', () => {
  it('returns the first answer when the gateway\'s own choice works', async () => {
    const { ctx, calls } = fake({ '/gemini/v1/music': () => track('a') });
    const { result, attempts, account } = await music(ctx);
    expect(attempts).toBe(1);
    expect(account).toBe('a');
    expect(result.data.assets).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).not.toHaveProperty('account');
  });

  it('walks the roster past a 422 "try again" and a 200 apology to the account that works', async () => {
    let unpinned = 0;
    const { ctx, calls } = fake({
      '/gemini/v1/accounts': roster,
      '/gemini/v1/music': (body) => {
        if (!body['account']) {
          unpinned += 1;
          return hiccup422;
        }
        if (body['account'] === 'a') return hiccup200;
        if (body['account'] === 'b') return track('b');
        return hiccup422;
      },
    });
    const { result, attempts, account } = await music(ctx);
    expect(unpinned).toBe(1);
    expect(attempts).toBe(3);
    expect(account).toBe('b');
    expect(result.data.account).toBe('b');
    // The cooling account was never asked.
    expect(calls.map((call) => call.body?.['account'])).toEqual([undefined, undefined, 'a', 'b']);
    expect(ctx.reportProgress).toHaveBeenCalledWith(12, expect.stringContaining('trying account'));
  });

  it('does not walk the roster against a gateway that does not answer — it parks as an outage', async () => {
    const { ctx, calls } = fake({ '/gemini/v1/accounts': roster });
    (ctx.http.request as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      calls.push({ url, body: undefined });
      throw new Error('connect ECONNREFUSED 172.19.0.9:8000');
    });
    const error = await music(ctx).catch((cause: unknown) => cause);
    expect(errorCodeOf(error)).toBe(FailureCode.UPSTREAM_DOWN);
    expect((error as Error).message).toMatch(/Could not reach the AI gateway/);
    expect(calls).toHaveLength(1);
  });

  it('gives up transiently, naming every account, when all of them say try again', async () => {
    const { ctx } = fake({ '/gemini/v1/accounts': roster, '/gemini/v1/music': () => hiccup422 });
    const error = await music(ctx).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ToolTransientError);
    expect((error as Error).message).toMatch(/every gemini account tried \(a, b\)/);
    expect((error as ToolTransientError).retryAfterMs).toBe(60_000);
  });

  it('walks on whatever the caller says, and ends permanent when every account refused', async () => {
    // Music: "did not invoke its music generation tool" is per account, so
    // the node walks on it even when the wording is a refusal — and if every
    // account refuses, that is the answer.
    const refusal = { status: 422, body: { detail: 'Gemini did not invoke its music generation tool. Gemini response: I cannot make that.' } };
    const { ctx, calls } = fake({ '/gemini/v1/accounts': roster, '/gemini/v1/music': () => refusal });
    const error = await withAccountFallback(ctx, gateway, {
      wrapper: 'gemini',
      label: 'music',
      run: (account) =>
        gatewayRequest<{ account?: string }>(ctx, gateway, { wrapper: 'gemini', path: '/v1/music', body: { prompt: 'x', ...(account ? { account } : {}) } }),
      walkOn: (cause) => (cause as Error).message.includes('did not invoke its music generation tool'),
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as Error).message).toMatch(/every gemini account tried \(a, b\) refused/);
    expect(calls.filter((call) => call.url.endsWith('/v1/music'))).toHaveLength(3);
  });

  it("ends transient when every account's music tool failed in its own words (nova, 2026-10-18)", async () => {
    // A 422 is a permanent shape, but "Sorry, something went wrong" is the
    // tool failing, not the account refusing — minutes later the same
    // accounts made tracks. Failing the node stopped the run retrying.
    const failed = { status: 422, body: { detail: 'Gemini did not invoke its music generation tool. Gemini response: Sorry, something went wrong. Please try your request again.' } };
    const { ctx } = fake({ '/gemini/v1/accounts': roster, '/gemini/v1/music': () => failed });
    const error = await withAccountFallback(ctx, gateway, {
      wrapper: 'gemini',
      label: 'music',
      run: (account) =>
        gatewayRequest<{ account?: string }>(ctx, gateway, { wrapper: 'gemini', path: '/v1/music', body: { prompt: 'x', ...(account ? { account } : {}) } }),
      walkOn: (cause) => (cause as Error).message.includes('did not invoke its music generation tool'),
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ToolTransientError);
  });

  it('does not walk past a real refusal or a permanent failure', async () => {
    const refusal = { status: 422, body: { detail: 'Gemini replied without an image: I cannot create that.' } };
    const { ctx, calls } = fake({ '/gemini/v1/accounts': roster, '/gemini/v1/music': () => refusal });
    await expect(music(ctx)).rejects.toBeInstanceOf(ToolPermanentError);
    expect(calls).toHaveLength(1);

    // A signed-out *account* is walked (see below); a signed-out *roster* —
    // every ready account tried — is what parks, and keeps its code.
    const signedOut = { status: 401, body: { detail: 'no account', code: 'signed_out' } };
    const second = fake({ '/gemini/v1/accounts': roster, '/gemini/v1/music': () => signedOut });
    await expect(music(second.ctx)).rejects.toMatchObject({ name: 'ToolPermanentError', code: 'SIGNED_OUT' });
    // The unpinned call, then the two ready accounts — never the cooling one.
    expect(second.calls.filter((call) => call.url.endsWith('/v1/music'))).toHaveLength(3);
  });

  it('still surfaces the failure when the roster cannot be read', async () => {
    const { ctx, calls } = fake({ '/gemini/v1/music': () => hiccup422 });
    await expect(music(ctx)).rejects.toBeInstanceOf(ToolTransientError);
    expect(calls.filter((call) => call.url.endsWith('/v1/music'))).toHaveLength(1);
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not read the gemini roster'));
  });
});

describe('a provider\'s "try again" on a media route', () => {
  it('is transient, where a refusal on the same route is permanent', () => {
    const at = (detail: string) => parseFailure(422, {}, JSON.stringify({ detail }));
    const opts = { wrapper: 'gemini' as const, path: '/v1/music', baseUrl: 'http://gw:8000' };
    expect(classifyFailure(at('Gemini response: Something went wrong. Please try again.'), opts)).toBeInstanceOf(ToolTransientError);
    expect(classifyFailure(at('Gemini replied without music: I cannot generate copyrighted songs.'), opts)).toBeInstanceOf(ToolPermanentError);
    expect(isProviderHiccup('a temporary hiccup')).toBe(true);
    expect(isProviderHiccup('not able to do that')).toBe(false);
  });
});

describe('the walk skips profiles whose cookies have expired', () => {
  it('goes to the live account instead of spending its attempts on dead ones', async () => {
    // The roster the gateway actually served on nova: mostly expired, and
    // most of the expired ones still flagged ready.
    const { readRoster } = await import('./health.js');
    const accounts = [
      { id: 'dead-1', ready: true, cooling: false, detail: 'Gemini session unavailable: UNAUTHENTICATED - cookies have expired' },
      { id: 'dead-2', ready: true, cooling: false, detail: 'Gemini session unavailable: UNAUTHENTICATED - cookies have expired' },
      { id: 'live-1', ready: true, cooling: false, detail: null },
    ];
    const ctx = {
      http: {
        request: async () => ({
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          url: 'http://gateway/gemini/v1/accounts',
          redirects: [],
          durationMs: 1,
          body: Buffer.from(JSON.stringify({ accounts })),
        }),
      },
      signal: new AbortController().signal,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    } as never;

    const roster = await readRoster(ctx, { baseUrl: 'http://gateway', apiKey: 'k' }, 'gemini');
    expect(roster.filter((a) => a.ready).map((a) => a.id)).toEqual(['live-1']);
  });
});

describe('the walk tries accounts that just failed last', () => {
  it("puts a profile whose image tool did not run behind every clean one", async () => {
    // nova, 2026-10-04: the sheet's four attempts went to the same three
    // profiles that never draw, in roster order, while fourteen clean ones waited.
    const { readRoster } = await import('./health.js');
    const noTool = 'Gemini did not invoke its image generation tool. Image generation requires a signed-in 18+ account';
    const accounts = [
      { id: 'p7', ready: true, cooling: false, detail: noTool },
      { id: 'p4', ready: true, cooling: false, detail: noTool },
      { id: 'p10', ready: true, cooling: false, detail: null },
      { id: 'p11', ready: true, cooling: false, detail: null },
    ];
    const ctx = {
      http: {
        request: async () => ({
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          url: 'http://gateway/gemini/v1/accounts',
          redirects: [],
          durationMs: 1,
          body: Buffer.from(JSON.stringify({ accounts })),
        }),
      },
      signal: new AbortController().signal,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    } as never;

    const roster = await readRoster(ctx, { baseUrl: 'http://gateway', apiKey: 'k' }, 'gemini');
    expect(roster.map((a) => a.id)).toEqual(['p10', 'p11', 'p7', 'p4']);
  });
});

describe('the Flow walk pins the account that can start soonest', () => {
  it('never the first usable one when it is capped for the day and others are idle', async () => {
    // nova, 2026-09-29: a7jpdlzl had made its three clips today and could not
    // start until the afternoon; hplfynsr had made none. The walk took a7jpdlzl.
    const { readRoster } = await import('./health.js');
    const accounts = [
      { account: 'a7jpdlzl-profile-4', usable: true, state: 'resting', today: 3, next_slot_at: '2026-09-29T09:01:37Z' },
      { account: 'evgymcvf-profile-2', usable: true, state: 'resting', today: 1, next_slot_at: '2026-09-29T03:00:00Z' },
      { account: 'hplfynsr-profile-5', usable: true, state: 'ready', today: 0, next_slot_at: null },
      { account: 'dhgauejg-profile-6', usable: true, state: 'ready', today: 2, next_slot_at: null },
    ];
    const ctx = {
      http: {
        request: async () => ({
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          url: 'http://gateway/flow/v1/limits',
          redirects: [],
          durationMs: 1,
          body: Buffer.from(JSON.stringify({ accounts })),
        }),
      },
      signal: new AbortController().signal,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    } as never;

    const roster = await readRoster(ctx, { baseUrl: 'http://gateway', apiKey: 'k' }, 'flow');
    expect(roster.map((a) => a.id)).toEqual(['hplfynsr-profile-5', 'dhgauejg-profile-6', 'evgymcvf-profile-2', 'a7jpdlzl-profile-4']);
  });
});

describe('a signed-out account is walked, not parked', () => {
  const signedOut = {
    status: 401,
    body: { code: 'signed_out', detail: 'Gemini session unavailable: UNAUTHENTICATED - Session is not authenticated or cookies have expired.' },
  };

  it('moves on to a live account when the gateway\'s own choice has expired', async () => {
    // Nova, 2026-09-20: the gateway's unpinned choice was one of fifteen
    // expired profiles, the lab read its `signed_out` as "every account" and
    // parked, and four live accounts beside it were never asked.
    const { ctx } = fake({
      '/gemini/v1/accounts': () => ({
        status: 200,
        body: {
          accounts: [
            { id: 'dead', ready: true, detail: 'Gemini session unavailable: UNAUTHENTICATED - cookies have expired' },
            { id: 'live', ready: true, detail: null },
          ],
        },
      }),
      '/gemini/v1/music': (body) => (body['account'] === 'live' ? track('live') : signedOut),
    });
    const { account, attempts } = await music(ctx);
    expect(account).toBe('live');
    expect(attempts).toBe(2);
  });

  it('parks — the code kept — only once every live account has been tried', async () => {
    const { ctx } = fake({
      '/gemini/v1/accounts': () => ({ status: 200, body: { accounts: [{ id: 'a', ready: true }, { id: 'b', ready: true }] } }),
      '/gemini/v1/music': () => signedOut,
    });
    await expect(music(ctx)).rejects.toMatchObject({ code: 'SIGNED_OUT' });
    await expect(music(ctx)).rejects.toThrow(/every gemini account tried .* is signed out/i);
  });
});

describe('a job queued behind a capped pinned account moves', () => {
  const ctxWith = (accounts: unknown[]) =>
    ({
      http: {
        request: async () => ({
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          url: 'http://gateway/flow/v1/limits',
          redirects: [],
          durationMs: 1,
          body: Buffer.from(JSON.stringify({ accounts })),
        }),
      },
      signal: new AbortController().signal,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    }) as never;
  const gateway = { baseUrl: 'http://gateway', apiKey: 'k' };
  const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

  it('to an idle account when the pinned one is capped for hours (nova, 2026-09-29)', async () => {
    const { stalePinOf } = await import('./jobs.js');
    const verdict = await stalePinOf(
      ctxWith([
        { account: 'a7jpdlzl-profile-4', usable: true, remaining: 0, today: 3, next_slot_at: later(330) },
        { account: 'dhgauejg-profile-6', usable: true, remaining: 1, today: 2, next_slot_at: null },
        { account: 'rnjllkz8-profile-14', usable: true, remaining: 1, today: 0, next_slot_at: null },
        { account: 'hnjqmo7s-profile-1', usable: false, remaining: 1, today: 0, next_slot_at: null },
      ]),
      gateway,
      'a7jpdlzl-profile-4',
    );
    expect(verdict?.account).toBe('rnjllkz8-profile-14');
  });

  it('not when the pinned account is only pausing a few minutes', async () => {
    const { stalePinOf } = await import('./jobs.js');
    const verdict = await stalePinOf(
      ctxWith([
        { account: 'a', usable: true, remaining: 0, today: 1, next_slot_at: later(5) },
        { account: 'b', usable: true, remaining: 1, today: 0, next_slot_at: null },
      ]),
      gateway,
      'a',
    );
    expect(verdict).toBeNull();
  });

  it('not when no other account could start it sooner', async () => {
    const { stalePinOf } = await import('./jobs.js');
    const verdict = await stalePinOf(
      ctxWith([
        { account: 'a', usable: true, remaining: 0, today: 3, next_slot_at: later(300) },
        { account: 'b', usable: true, remaining: 0, today: 3, next_slot_at: later(200) },
      ]),
      gateway,
      'a',
    );
    expect(verdict).toBeNull();
  });
});

describe('the walk asks preferred accounts first', () => {
  const preferring = (ctx: ToolContext, prefer: string[]) =>
    withAccountFallback(ctx, gateway, {
      wrapper: 'gemini',
      label: 'music',
      prefer,
      run: (account) =>
        gatewayRequest<{ text?: string; assets?: { kind: string }[]; account?: string }>(ctx, gateway, {
          wrapper: 'gemini',
          path: '/v1/music',
          body: { prompt: 'x', ...(account ? { account } : {}) },
        }),
    });

  it('pins the first call to the remembered account instead of the gateway choosing', async () => {
    const { ctx, calls } = fake({ '/gemini/v1/accounts': roster, '/gemini/v1/music': (body) => track(String(body['account'])) });
    const { account, attempts } = await preferring(ctx, ['b']);
    expect(account).toBe('b');
    expect(attempts).toBe(1);
    expect(calls.filter((call) => call.url.endsWith('/v1/music')).map((call) => call.body?.['account'])).toEqual(['b']);
  });

  it('skips a preferred account that has left the roster or is cooling, and lets the gateway choose', async () => {
    const { ctx, calls } = fake({ '/gemini/v1/accounts': roster, '/gemini/v1/music': () => track('a') });
    await preferring(ctx, ['gone', 'c']);
    expect(calls.filter((call) => call.url.endsWith('/v1/music')).map((call) => call.body?.['account'])).toEqual([undefined]);
  });
});
