import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayService } from './gateway.service.js';

/**
 * The service with its three collaborators faked: the vault (a list of
 * api-wrapper rows and their values), Redis (a map with TTLs ignored), and
 * `fetch` (the gateway's answers).
 */
function build(options: { rows?: Array<{ id: string; metadata: Record<string, string> }>; publicUrl?: string; housekeeper?: boolean } = {}) {
  const rows = options.rows ?? [{ id: 'cred-1', metadata: { baseUrl: 'http://gateway:8000' } }];
  const created: unknown[] = [];
  const credentials = {
    list: vi.fn(async () => rows),
    resolve: vi.fn(async (id: string) => {
      if (!rows.some((row) => row.id === id)) throw new Error(`No credential ${id}`);
      return { baseUrl: 'http://gateway:8000/', apiKey: 'gw-key' };
    }),
    create: vi.fn(async (input: unknown) => {
      created.push(input);
      return { id: 'new' };
    }),
  };
  const store = new Map<string, string>();
  const queue = {
    redis: {
      set: vi.fn(async (key: string, value: string) => void store.set(key, value)),
      getdel: vi.fn(async (key: string) => {
        const value = store.get(key) ?? null;
        store.delete(key);
        return value;
      }),
    },
  };
  const config = { API_PUBLIC_URL: options.publicUrl ?? 'https://lab.example/api', BETTER_AUTH_URL: 'https://lab.example' };
  const checks: Array<Record<string, unknown>> = [];
  const prisma = {
    client: {
      accountCheck: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => void checks.push(data)),
        createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => void checks.push(...data)),
      },
      accountRecovery: {
        upsert: vi.fn(async (args: { create: Record<string, unknown>; update: Record<string, unknown> }) => void saved.push(args)),
        updateMany: vi.fn(async () => ({ count: 0 })),
        deleteMany: vi.fn(async () => ({ count: 0 })),
        findMany: vi.fn(async () => []),
      },
      labSetting: { findMany: vi.fn(async () => []) },
      nodeMemory: { create: vi.fn(async () => ({})) },
    },
  };
  const saved: Array<{ create: Record<string, unknown>; update: Record<string, unknown> }> = [];
  const emitted: unknown[] = [];
  const events = { emit: vi.fn((event: unknown) => void emitted.push(event)) };
  const docker = { configured: options.housekeeper ?? true, restartGateway: vi.fn(async () => ({ restarted: 'homelab-gateway-1', at: 'now' })) };
  const artifacts = { upload: vi.fn(async () => ({ id: 'artifact-1' })) };
  const service = new GatewayService(credentials as never, queue as never, config as never, prisma as never, docker as never, events as never, artifacts as never);
  return { service, credentials, created, store, checks, docker, saved, emitted, artifacts };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('seeding the container credential', () => {
  it('creates one row for GATEWAY_URL and never a second', async () => {
    const { service, created } = build({ rows: [] });
    expect(await service.seedFromEnv('http://gateway:8000/', 'k')).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ type: 'api-wrapper', values: { baseUrl: 'http://gateway:8000', apiKey: 'k' }, poolSlots: 1 });
  });

  it('leaves an existing row alone, trailing slash or not', async () => {
    const { service, created } = build();
    expect(await service.seedFromEnv('http://gateway:8000/', 'k')).toBe(false);
    expect(created).toHaveLength(0);
  });

  it('does nothing without both settings', async () => {
    const { service, created } = build({ rows: [] });
    expect(await service.seedFromEnv('', 'k')).toBe(false);
    expect(await service.seedFromEnv('http://gateway:8000', undefined)).toBe(false);
    expect(created).toHaveLength(0);
  });
});

describe('import tokens', () => {
  it('are single use and carry the command with the public address', async () => {
    const { service } = build();
    const minted = await service.mintImportToken('cred-1', 'user-1');
    expect(minted.command).toBe(
      `python3 <(curl -fsSL https://lab.example/api/gateway/exporter.py) --to https://lab.example/api/gateway/import --token ${minted.token}`,
    );
    expect(await service.consumeImportToken(minted.token)).toEqual({ credentialId: 'cred-1', userId: 'user-1' });
    expect(await service.consumeImportToken(minted.token)).toBeNull();
    expect(await service.consumeImportToken('')).toBeNull();
  });

  it('refuse a credential that is not a gateway', async () => {
    const { service } = build();
    await expect(service.mintImportToken('nope', 'u')).rejects.toThrow('No credential');
  });
});

describe('forwarding to the gateway', () => {
  it('sends the api key and turns a gateway error into an HTTP error with its detail', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ detail: 'A sign-in for flow/x is already open' }), { status: 409 });
      }),
    );
    const { service } = build();
    await expect(service.openSession('cred-1', { provider: 'flow', account: 'x', target: 'source', create: false })).rejects.toMatchObject({
      status: 409,
      message: 'Gateway: A sign-in for flow/x is already open',
    });
    expect(calls[0]!.url).toBe('http://gateway:8000/admin/sessions');
    expect((calls[0]!.init.headers as Record<string, string>)['x-api-key']).toBe('gw-key');
  });

  it('keeps the session token for the VNC bridge and never returns it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ id: 's1', token: 'secret', provider: 'flow', account: 'x', target: 'source', url: 'u', started_at: 1, expires_at: 2, seconds_left: 1, browser_alive: true, viewers: 0 }),
          { status: 201 },
        ),
      ),
    );
    const { service } = build();
    const session = await service.openSession('cred-1', { provider: 'flow', account: 'x', target: 'source', create: false });
    expect('token' in session).toBe(false);
    const target = await service.vncTarget('cred-1', 's1');
    expect(target).toEqual({ url: 'ws://gateway:8000/admin/sessions/s1/vnc?token=secret', apiKey: 'gw-key' });
    expect(await service.vncTarget('other', 's1')).toBeNull();
  });

  it('recovers a token from the gateway after a restart', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ session: { id: 's9', token: 't9', provider: 'gemini' } }))),
    );
    const { service } = build();
    expect((await service.vncTarget('cred-1', 's9'))?.url).toContain('token=t9');
    expect(await service.vncTarget('cred-1', 's8')).toBeNull();
  });

  it('reports a gateway that is away as 502', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    const { service } = build();
    await expect(service.accounts('cred-1')).rejects.toMatchObject({ status: 502 });
  });
});

describe('checking one account', () => {
  it('probes it and records the verdict as an account check', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ verdict: 'ok', detail: null }));
      }),
    );
    const { service, checks } = build();
    const result = await service.checkAccount('cred-1', 'chatgpt', 'profile-2');
    expect(bodies).toEqual([{ provider: 'chatgpt', account: 'profile-2' }]);
    expect(result).toMatchObject({ provider: 'chatgpt', account: 'profile-2', verdict: 'ok', detail: null });
    expect(checks[0]).toMatchObject({ credentialId: 'cred-1', provider: 'chatgpt', account: 'profile-2', state: 'ok' });
    expect(String(checks[0]!['runId'])).toMatch(/^manual-/);
  });

  it('says an account a restart has not loaded yet is loading, not missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: 'No chatgpt account profile-2' }), { status: 404 })));
    const { service, checks } = build();
    await expect(service.checkAccount('cred-1', 'chatgpt', 'profile-2')).rejects.toMatchObject({ status: 404, message: expect.stringContaining('restarts') });
    expect(checks).toHaveLength(0);
  });

  it('refuses a second check of the same account while one runs', async () => {
    let release: (() => void) | undefined;
    const answer = () => new Response(JSON.stringify({ verdict: 'ok' }));
    // The first probe hangs until released; any later one answers at once.
    vi.stubGlobal('fetch', vi.fn(() => (release ? Promise.resolve(answer()) : new Promise<Response>((resolve) => (release = () => resolve(answer()))))));
    const { service } = build();
    const first = service.checkAccount('cred-1', 'flow', 'p1');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await expect(service.checkAccount('cred-1', 'flow', 'p1')).rejects.toMatchObject({ status: 409 });
    release!();
    await first;
    await expect(service.checkAccount('cred-1', 'flow', 'p1')).resolves.toMatchObject({ verdict: 'ok' });
  });

  it('turns the account green with a fresh count, and tells every open screen', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ verdict: 'ok', detail: null }))));
    const { service, saved, emitted } = build();
    await service.checkAccount('cred-1', 'gemini', 'g1');
    expect(saved[0]!.update).toMatchObject({ state: 'recovered', attempts: 0, lastStep: 'manual' });
    expect(emitted).toEqual([{ type: 'account.status', credentialId: 'cred-1', provider: 'gemini', account: 'g1', state: 'recovered' }]);
  });

  it('a check that finds it signed out hands it to a person (red)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ verdict: 'signed_out', detail: 'login page' }))));
    const { service, saved } = build();
    await service.checkAccount('cred-1', 'chatgpt', 'c1');
    expect(saved[0]!.update).toMatchObject({ state: 'needs_person' });
  });
});

describe('the Auto switch', () => {
  it('saves an account override and announces it', async () => {
    const { service, saved, emitted } = build();
    await expect(service.setAccountAuto('cred-1', 'flow-1', 'flow', false)).resolves.toEqual({ provider: 'flow', account: 'flow-1', auto: false });
    expect(saved[0]!.update).toEqual({ auto: false });
    expect(emitted).toHaveLength(1);
  });

  it('turning it back on starts a fresh count', async () => {
    const { service, saved } = build();
    await service.setAccountAuto('cred-1', 'flow-1', 'flow', null);
    expect(saved[0]!.update).toMatchObject({ auto: null, state: 'idle', attempts: 0 });
  });
});

describe('restarting the gateway', () => {
  it('restarts the container beside the API through the housekeeper', async () => {
    vi.stubEnv('GATEWAY_URL', 'http://gateway:8000/');
    const { service, docker } = build();
    expect(await service.restartable('cred-1')).toEqual({ restartable: true, reason: null });
    await service.restart('cred-1');
    expect(docker.restartGateway).toHaveBeenCalledOnce();
  });

  it('refuses a gateway on another machine', async () => {
    vi.stubEnv('GATEWAY_URL', 'http://elsewhere:8000');
    const { service, docker } = build();
    expect((await service.restartable('cred-1')).restartable).toBe(false);
    await expect(service.restart('cred-1')).rejects.toMatchObject({ status: 409 });
    expect(docker.restartGateway).not.toHaveBeenCalled();
  });

  it('refuses when there is no housekeeper to ask', async () => {
    vi.stubEnv('GATEWAY_URL', 'http://gateway:8000');
    const { service } = build({ housekeeper: false });
    expect(await service.restartable('cred-1')).toMatchObject({ restartable: false, reason: expect.stringContaining('housekeeper') });
  });
});

describe('finishing a sign-in', () => {
  const verdict = (over: Record<string, unknown>) => ({
    id: 's1', provider: 'chatgpt', account: 'profile-15', target: 'source', url: 'u', started_at: 1, expires_at: 2,
    seconds_left: 0, browser_alive: false, viewers: 0, finished: true, restart_required: false, ...over,
  });

  it('records the Google login a Google sign-in proves, and nothing else in the jar', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(verdict({ provider: 'gemini', signed_in: true, providers: ['flow', 'gemini', 'chatgpt'], google_accounts: ['a@x'] })))));
    const { service, checks } = build();
    await service.finishSession('cred-1', 's1');
    expect(checks.map((c) => `${c['provider']}:${c['state']}:${c['email']}`)).toEqual(['flow:signed_in:a@x', 'gemini:signed_in:a@x']);
    expect(String(checks[0]!['runId'])).toMatch(/^finish-/);
  });

  it('records only Facebook for a Facebook sign-in (2026-10-18: it turned Gemini green, then signed out)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(verdict({ provider: 'facebook', signed_in: true, providers: ['flow', 'gemini', 'chatgpt', 'facebook'] })))));
    const { service, checks } = build();
    await service.finishSession('cred-1', 's1');
    expect(checks.map((c) => c['provider'])).toEqual(['facebook']);
  });

  it('checks the account for real after the window closes — a Google login through Gemini', async () => {
    const fetch = vi.fn(async (url: string | URL, _init?: RequestInit) =>
      String(url).endsWith('/admin/sessions/probe')
        ? new Response(JSON.stringify({ verdict: 'ok', detail: null }))
        : new Response(JSON.stringify(verdict({ provider: 'flow', signed_in: null, providers: [] }))),
    );
    vi.stubGlobal('fetch', fetch);
    const { service, checks } = build();
    await service.finishSession('cred-1', 's1');
    await vi.waitFor(() => expect(checks.some((c) => c['provider'] === 'gemini' && c['state'] === 'ok')).toBe(true));
    const probed = fetch.mock.calls.find(([url]) => String(url).endsWith('/admin/sessions/probe'));
    expect(JSON.parse(String((probed![1] as RequestInit).body))).toMatchObject({ provider: 'gemini' });
  });

  it('records nothing when the login did not take', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(verdict({ signed_in: false, providers: [] })))));
    const { service, checks } = build();
    await service.finishSession('cred-1', 's1');
    expect(checks).toHaveLength(0);
  });
});
