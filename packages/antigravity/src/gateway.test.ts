import { formatRefreshParts } from '@cortexkit/antigravity-auth-core';
import { beforeEach, describe, expect, test, it, vi } from 'vitest';
import {
  AccountAccessError,
  AccountAuthenticationError,
  AccountCooldownError,
  AccountRequestTimeoutError,
} from './errors.js';
import { AntigravityGateway, parseQuotaStatuses, type GatewayDependencies } from './gateway.js';
import { reasoningVariant } from './reasoning.js';
import { MemoryAccountStore } from './test-store.js';

const TERMINAL_SSE =
  'data: {"response":{"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n';

function connect(
  store: MemoryAccountStore,
  email: string,
  refreshToken: string,
): Promise<{ id: string }> {
  return store.upsert({
    email,
    label: null,
    refreshToken,
    projectId: 'project',
    managedProjectId: null,
  });
}

function deps(overrides: Partial<GatewayDependencies> = {}): GatewayDependencies {
  return {
    refresh: async (refresh) => ({
      access: `access-${refresh}`,
      refresh,
      expires: Date.now() + 3_600_000,
    }),
    project: async (auth) => ({ auth, effectiveProjectId: 'project' }),
    send: async () => new Response(TERMINAL_SSE, { status: 200 }),
    now: Date.now,
    ...overrides,
  };
}

describe('the Antigravity transport', () => {
  let store: MemoryAccountStore;

  beforeEach(() => {
    store = new MemoryAccountStore();
  });

  test('uses the named account, falls back past a 404, and keeps its id across a token rotation', async () => {
    const first = await connect(store, 'one@example.test', 'refresh-one');
    const second = await connect(store, 'two@example.test', 'refresh-two');

    const urls: string[] = [];
    const authorizations: string[] = [];
    let seenRefreshToken = '';

    const gateway = new AntigravityGateway(
      store,
      deps({
        refresh: async (token) => {
          seenRefreshToken = token;
          return {
            access: 'access-two',
            refresh: 'rotated-refresh-two',
            expires: Date.now() + 3_600_000,
          };
        },
        project: async (auth) => ({
          auth: {
            ...auth,
            refresh: formatRefreshParts({
              refreshToken: 'rotated-refresh-two',
              projectId: 'project-two',
              managedProjectId: 'managed-two',
            }),
          },
          effectiveProjectId: 'managed-two',
        }),
        send: async (url, init) => {
          urls.push(url);
          authorizations.push(new Headers(init.headers).get('authorization') ?? '');
          return urls.length === 1
            ? new Response('missing', { status: 404 })
            : new Response(TERMINAL_SSE, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              });
        },
      }),
      { minIntervalMs: 0 },
    );

    const result = await gateway.chat(
      { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'hello' }] },
      second.id,
    );
    await result.response.text();

    expect(seenRefreshToken).toBe('refresh-two');
    expect(result.accountId).toBe(second.id);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('daily-cloudcode');
    expect(urls[1]).toContain('cloudcode-pa.googleapis.com');
    expect(authorizations).toEqual(['Bearer access-two', 'Bearer access-two']);

    // The rotation wrote a new refresh token; the id is the credential row's
    // and does not move with it.
    expect((await store.list()).map((account) => account.id)).toEqual([first.id, second.id]);
    expect((await store.secrets(second.id)).refreshToken).toBe('rotated-refresh-two');
  });

  test('sends native Google Search as the whole tool list', async () => {
    const account = await connect(store, 'one@example.test', 'refresh');
    let envelope: Record<string, unknown> | undefined;

    const gateway = new AntigravityGateway(
      store,
      deps({
        send: async (_url, init) => {
          envelope = JSON.parse(String(init.body)) as Record<string, unknown>;
          return new Response(TERMINAL_SSE, { status: 200 });
        },
      }),
      { minIntervalMs: 0 },
    );

    const result = await gateway.chat(
      {
        model: 'gemini-3.5-flash',
        messages: [{ role: 'user', content: 'What changed today?' }],
        web_search: true,
      },
      account.id,
    );
    await result.response.text();

    expect((envelope?.request as { tools?: unknown[] }).tools).toEqual([{ google_search: {} }]);
  });

  test('maps a reasoning effort onto the model tier, and refuses one the model lacks', async () => {
    const account = await connect(store, 'one@example.test', 'refresh');
    const envelopes: Record<string, unknown>[] = [];

    const gateway = new AntigravityGateway(
      store,
      deps({
        send: async (_url, init) => {
          envelopes.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return new Response(TERMINAL_SSE, { status: 200 });
        },
      }),
      { minIntervalMs: 0 },
    );

    const result = await gateway.chat(
      {
        model: 'antigravity-gemini-3.8-flash',
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'Think' }],
      },
      account.id,
    );
    await result.response.text();

    expect(
      (envelopes[0]?.request as { generationConfig?: { thinkingConfig?: unknown } })
        .generationConfig?.thinkingConfig,
    ).toEqual({ includeThoughts: true, thinkingLevel: 'high' });

    // A model Antigravity no longer serves is asked as Gemini 3.8 Flash
    // (2026-10-31), so its effort is 3.8 Flash's to honour…
    const retired = await gateway.chat(
      {
        model: 'antigravity-claude-sonnet-4-6-thinking',
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'Think' }],
      },
      account.id,
    );
    await retired.response.text();
    expect(retired.effectiveModel).toMatch(/^gemini-3\.8-flash/);

    // …and an effort a model lacks is still refused rather than downgraded.
    expect(() => reasoningVariant('antigravity-claude-sonnet-4-6-thinking', 'high')).toThrow(
      /does not support reasoning effort high/,
    );
  });

  test('retries a 401 once, on the same account, with a forced refresh', async () => {
    const account = await connect(store, 'one@example.test', 'refresh');
    let refreshes = 0;
    let sends = 0;

    const gateway = new AntigravityGateway(
      store,
      deps({
        refresh: async () => ({
          access: `access-${++refreshes}`,
          refresh: 'refresh',
          expires: Date.now() + 3_600_000,
        }),
        send: async () =>
          ++sends === 1
            ? new Response('unauthorized', { status: 401 })
            : new Response(TERMINAL_SSE, { status: 200 }),
      }),
      { minIntervalMs: 0 },
    );

    const result = await gateway.chat(
      { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'hello' }] },
      account.id,
    );
    await result.response.text();

    expect(result.response.status).toBe(200);
    expect(result.accountId).toBe(account.id);
    expect(refreshes).toBe(2);
    expect(sends).toBe(2);
  });

  test('serialises generations on one account but not across accounts', async () => {
    const first = await connect(store, 'one@example.test', 'refresh-one');
    const second = await connect(store, 'two@example.test', 'refresh-two');
    let sends = 0;

    const gateway = new AntigravityGateway(
      store,
      deps({
        send: async () => {
          sends += 1;
          return new Response(TERMINAL_SSE, { status: 200 });
        },
      }),
      { minIntervalMs: 0 },
    );

    const active = await gateway.chat(
      { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'first' }] },
      first.id,
    );
    const queued = gateway.chat(
      { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'second' }] },
      first.id,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    expect(sends).toBe(1);

    const independent = await gateway.chat(
      { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'other' }] },
      second.id,
    );
    expect(sends).toBe(2);

    await independent.response.text();
    await active.response.text();
    const next = await queued;
    expect(sends).toBe(3);
    await next.response.text();
  });

  test('a Retry-After cools only the account that earned it, and the row remembers', async () => {
    const first = await connect(store, 'one@example.test', 'refresh-one');
    const second = await connect(store, 'two@example.test', 'refresh-two');
    let sends = 0;

    const gateway = new AntigravityGateway(
      store,
      deps({
        send: async () =>
          ++sends === 1
            ? new Response('limited', { status: 429, headers: { 'retry-after': '30' } })
            : new Response(TERMINAL_SSE, { status: 200 }),
      }),
      { minIntervalMs: 0 },
    );

    const limited = await gateway.chat(
      { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'first' }] },
      first.id,
    );
    await limited.response.text();

    // Persisted, not held in the gateway: the API and the worker are separate
    // processes and a cooldown only one knows is one the other walks into.
    const cooled = (await store.list()).find((account) => account.id === first.id);
    expect(cooled?.cooldownUntil).toBeGreaterThan(Date.now());
    expect(cooled?.cooldownReason).toBe('rate-limit');

    await expect(
      gateway.chat(
        { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'again' }] },
        first.id,
      ),
    ).rejects.toThrow(AccountCooldownError);

    const other = await gateway.chat(
      { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'other' }] },
      second.id,
    );
    expect(other.response.status).toBe(200);
    expect(sends).toBe(2);
    await other.response.text();
  });

  test('the request timeout stops the endpoint walk rather than trying the next one', async () => {
    const account = await connect(store, 'one@example.test', 'refresh');
    let sends = 0;

    const gateway = new AntigravityGateway(
      store,
      deps({
        send: async (_url, _init, options) => {
          sends += 1;
          return new Promise<Response>((_resolve, reject) => {
            options.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
              once: true,
            });
          });
        },
      }),
      { minIntervalMs: 0, requestTimeoutMs: 20 },
    );

    await expect(
      gateway.chat(
        { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'hello' }] },
        account.id,
      ),
    ).rejects.toThrow(AccountRequestTimeoutError);
    expect(sends).toBe(1);
  });

  test('a refresh Google will not honour asks for a reconnection', async () => {
    const account = await connect(store, 'one@example.test', 'expired');

    const gateway = new AntigravityGateway(
      store,
      deps({
        refresh: async () => {
          throw new Error('invalid_grant');
        },
      }),
      { minIntervalMs: 0 },
    );

    await expect(
      gateway.chat(
        { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'hello' }] },
        account.id,
      ),
    ).rejects.toThrow(AccountAuthenticationError);
  });

  test('a stalled body is cancelled and the account is released to the next request', async () => {
    const account = await connect(store, 'one@example.test', 'refresh');
    let sends = 0;

    const gateway = new AntigravityGateway(
      store,
      deps({
        send: async () => {
          sends += 1;
          return sends === 1
            ? new Response(new ReadableStream<Uint8Array>(), { status: 200 })
            : new Response(TERMINAL_SSE, { status: 200 });
        },
      }),
      { minIntervalMs: 0, requestTimeoutMs: 20 },
    );

    const stalled = await gateway.chat(
      { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'stall' }] },
      account.id,
    );
    const queued = gateway.chat(
      { model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'next' }] },
      account.id,
    );

    await expect(stalled.response.text()).rejects.toThrow(/timed out/);
    const next = await queued;
    expect(await next.response.text()).toBe(TERMINAL_SSE);
    expect(sends).toBe(2);
  });
});

describe('reading a quota failure', () => {
  /**
   * The fixtures are `auth-core`'s **real** message format, taken from
   * `quota-manager.js`: a `'; '`-joined list of
   * `retrieveUserQuotaSummary <status> at <endpoint>[: <body>]`. The standalone
   * server's own test asserted against `'retrieveUserQuotaSummary 403'`, a
   * shape the library never produces — a fixture that proves a parser against
   * a fiction proves nothing.
   */
  const denied =
    'retrieveUserQuotaSummary 403 at https://daily-cloudcode-pa.googleapis.com: permission denied; retrieveUserQuotaSummary 403 at https://cloudcode-pa.googleapis.com: permission denied';
  const rejected = 'retrieveUserQuotaSummary 401 at https://daily-cloudcode-pa.googleapis.com';
  const network =
    'retrieveUserQuotaSummary network error at https://daily-cloudcode-pa.googleapis.com: fetch failed';

  test('reads the statuses out of the joined attempt list', () => {
    expect(parseQuotaStatuses(denied)).toEqual([403, 403]);
    expect(parseQuotaStatuses(rejected)).toEqual([401]);
  });

  test('finds nothing in a network failure, which carries no status', () => {
    expect(parseQuotaStatuses(network)).toEqual([]);
  });

  test('does not mistake three digits elsewhere in the message for a status', () => {
    // The default Antigravity project id really is of this shape, and a body
    // is echoed into the message verbatim. A loose `/\b403\b/` — which is what
    // the standalone server used — matches both.
    expect(
      parseQuotaStatuses(
        'retrieveUserQuotaSummary 500 at https://daily-cloudcode-pa.googleapis.com: project rising-fact-403fc returned 401 earlier',
      ),
    ).toEqual([500]);
  });

  test('a 403 is an entitlement refusal and a 401 asks for a reconnect', async () => {
    const store = new MemoryAccountStore();
    const account = await connect(store, 'one@example.test', 'refresh');

    const forMessage = (message: string): AntigravityGateway =>
      new AntigravityGateway(
        store,
        deps({
          quota: async () => {
            throw new Error(message);
          },
        }),
        { minIntervalMs: 0 },
      );

    await expect(forMessage(denied).quota(account.id)).rejects.toThrow(AccountAccessError);
    await expect(forMessage(rejected).quota(account.id)).rejects.toThrow(
      AccountAuthenticationError,
    );
  });

  test('a 401 on a cached token is retried once on a fresh one before it means reconnect', async () => {
    // Local lab, 2026-10-31: every account read "must be reconnected" while
    // its stored refresh token was fine — the readiness path reused a cached
    // access token Google had stopped taking, and never refreshed it.
    const store = new MemoryAccountStore();
    const account = await connect(store, 'one@example.test', 'refresh');
    let quotaCalls = 0;
    const gateway = new AntigravityGateway(
      store,
      deps({
        quota: async () => {
          quotaCalls += 1;
          if (quotaCalls === 1) throw new Error(rejected);
          return { summary: { groups: [] } } as never;
        },
      }),
      { minIntervalMs: 0 },
    );

    await expect(gateway.quota(account.id)).resolves.toMatchObject({ account_id: account.id });
    expect(quotaCalls).toBe(2);
  });

  test('a 401 that a fresh token does not fix still asks for a reconnect', async () => {
    const store = new MemoryAccountStore();
    const account = await connect(store, 'one@example.test', 'refresh');
    let quotaCalls = 0;
    const gateway = new AntigravityGateway(
      store,
      deps({
        quota: async () => {
          quotaCalls += 1;
          throw new Error(rejected);
        },
      }),
      { minIntervalMs: 0 },
    );

    await expect(gateway.quota(account.id)).rejects.toThrow(AccountAuthenticationError);
    expect(quotaCalls).toBe(2);
  });

  test('a successful read vouches for the account for a while', async () => {
    const store = new MemoryAccountStore();
    const account = await connect(store, 'one@example.test', 'refresh');
    let quotaCalls = 0;

    const gateway = new AntigravityGateway(
      store,
      deps({
        quota: async () => {
          quotaCalls += 1;
          return { summary: { groups: [] } } as never;
        },
      }),
      { minIntervalMs: 0 },
    );

    await gateway.ensureAvailable(account.id);
    await gateway.ensureAvailable(account.id);
    expect(quotaCalls).toBe(1);
  });

  it('refreshes an expired answer in the background instead of blocking the turn', async () => {
    const { MemoryAccountStore } = await import('./test-store.js');
    const store = new MemoryAccountStore();
    await store.upsert({ email: 'two@example.com', refreshToken: 'r', projectId: null, managedProjectId: null });
    const [account] = await store.list();
    let now = 0;
    let release!: () => void;
    let quotaCalls = 0;
    const gateway = new AntigravityGateway(
      store,
      deps({
        now: () => now,
        quota: async () => {
          quotaCalls += 1;
          if (quotaCalls === 2) await new Promise<void>((resolve) => (release = resolve));
          return { summary: { groups: [] } } as never;
        },
      }),
      { minIntervalMs: 0, availabilityTtlMs: 1000 },
    );

    await gateway.ensureAvailable(account!.id);
    now = 5000;
    // Returns at once — had it awaited the refresh, which never resolves until
    // `release`, this line would hang the test.
    await gateway.ensureAvailable(account!.id);
    await vi.waitFor(() => expect(quotaCalls).toBe(2));
    release();
  });
});

describe('readiness records an unentitled account', () => {
  it('marks accountIneligible when the quota read 403s, and only once', async () => {
    // Two accounts were signed in but not entitled to Antigravity, and 403'd
    // every job admission handed them. A 403 is permanent (ADR 0032), so the
    // probe that finds it writes it down and the account leaves the pool.
    const { MemoryAccountStore } = await import('./test-store.js');
    const store = new MemoryAccountStore();
    await store.upsert({ email: 'nope@example.com', refreshToken: 'r', projectId: null, managedProjectId: null });
    const [account] = await store.list();
    const patch = vi.spyOn(store, 'patch');

    const gateway = new AntigravityGateway(store, undefined, { minIntervalMs: 0 });
    vi.spyOn(gateway, 'quota').mockRejectedValue(new AccountAccessError(account!.id, new Error('403')));

    const first = await gateway.readiness();
    expect(first.data[0]?.ready).toBe(false);
    expect(patch).toHaveBeenCalledWith(account!.id, { accountIneligible: true });
    expect(first.recommendedAccountId).toBeNull();

    // Already flagged: readiness filters it out entirely and writes nothing more.
    patch.mockClear();
    const second = await gateway.readiness();
    expect(second.data).toHaveLength(0);
    expect(patch).not.toHaveBeenCalled();
  });
});

describe('a 429 benches the account only when Google asked it to', () => {
  /** Answers 429 with, or without, a Retry-After; reports whether the row was benched. */
  async function benchedBy429(retryAfter: string | null): Promise<boolean> {
    const store = new MemoryAccountStore();
    const account = await connect(store, 'a@example.test', 'refresh-a');
    const patch = vi.spyOn(store, 'patch');
    const gateway = new AntigravityGateway(
      store,
      deps({
        send: async () =>
          new Response('{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota)."}}', {
            status: 429,
            headers: retryAfter ? { 'retry-after': retryAfter } : {},
          }),
      }),
      { minIntervalMs: 0 },
    );
    const result = await gateway.chat(
      { model: 'gemini-flash', messages: [{ role: 'user', content: 'x' }], stream: false } as never,
      account.id,
    );
    await result.response.text(); // releases the account's queue slot
    return patch.mock.calls.some(
      ([, changes]) => (changes as { cooldownReason?: string }).cooldownReason === 'rate-limit',
    );
  }

  test("keeps a model's exhaustion off the account, so the ladder can reach one that works", async () => {
    // Nova, 2026-09-20: a brand-new account at 100% on every quota bucket,
    // `gemini-flash` answering RESOURCE_EXHAUSTED and `claude-sonnet-4-6`
    // answering instantly — until the flash 429 benched the whole account for
    // a made-up minute and the next model on the ladder hit "cooling down".
    expect(await benchedBy429(null)).toBe(false);
  });

  test('still benches it when Google names a wait — that one is the account', async () => {
    expect(await benchedBy429('60')).toBe(true);
  });
});
