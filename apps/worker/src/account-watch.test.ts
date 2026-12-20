import { describe, expect, it, vi } from 'vitest';
import type { GatewayAccount, GatewayRoster } from '@homelab/shared';
import { FRESH_FINE_MS, createAccountWatch, flowCapacityLow, newlyBad, newlyFine } from './account-watch.js';

const account = (id: string, over: Partial<GatewayAccount> = {}): GatewayAccount => ({
  id, email: null, label: null, ready: true, started: true, signed_out: false, cooling: false, suspended: false, detail: null, ...over,
});
const roster = (providers: Record<string, GatewayAccount[]>): GatewayRoster => ({
  providers: Object.fromEntries(Object.entries(providers).map(([slug, accounts]) => [slug, { label: slug, loaded: true, runtime: true, accounts }])),
  imported: [],
  source_root: null,
  restart_required: false,
  session: null,
});
const now = Date.parse('2026-09-28T09:00:00Z');

describe('what went bad since the last check', () => {
  it('reports a signed-out account and a flagged one the checks do not know about', () => {
    const found = newlyBad(
      roster({ flow: [account('p1'), account('p2', { signed_out: true, detail: 'marketing page' })], chatgpt: [account('p3')] }),
      [{ account: 'p1', state: 'flagged', flagged_until: '2026-09-29T09:00:00Z', flag_reason: 'unusual activity' }],
      [],
      now,
    );
    expect(found.map((p) => `${p.provider}/${p.account}:${p.state}`)).toEqual(['flow/p1:flagged', 'flow/p2:signed_out']);
    expect(found[1]!.detail).toContain('marketing page');
  });

  it('stays quiet about what the latest check already says', () => {
    const found = newlyBad(roster({ flow: [account('p2', { signed_out: true })] }), [], [{ provider: 'flow', account: 'p2', state: 'signed_out', checkedAt: new Date(now - 3_600_000) }], now);
    expect(found).toEqual([]);
  });

  it('lets a fresh sign-in outrank the roster that has not caught up', () => {
    const signedOut = roster({ chatgpt: [account('p15', { signed_out: true })] });
    const justNow = [{ provider: 'chatgpt', account: 'p15', state: 'signed_in', checkedAt: new Date(now - 60_000) }];
    expect(newlyBad(signedOut, [], justNow, now)).toEqual([]);
    const longAgo = [{ ...justNow[0]!, checkedAt: new Date(now - FRESH_FINE_MS - 1) }];
    expect(newlyBad(signedOut, [], longAgo, now)).toHaveLength(1);
  });
});

describe('what came back since the last check', () => {
  it('records an account that was flagged or signed out and works again, and nothing else', () => {
    const latest = [
      { provider: 'flow', account: 'p1', state: 'flagged', checkedAt: new Date(now - 3_600_000) },
      { provider: 'flow', account: 'p2', state: 'signed_out', checkedAt: new Date(now - 3_600_000) },
      { provider: 'chatgpt', account: 'p3', state: 'signed_out', checkedAt: new Date(now - 3_600_000) },
      { provider: 'flow', account: 'p4', state: 'ok', checkedAt: new Date(now - 3_600_000) },
    ];
    const back = newlyFine(
      roster({ flow: [account('p1'), account('p2', { detail: 'cookies have expired' }), account('p4')], chatgpt: [account('p3', { signed_out: true })] }),
      [],
      latest,
    );
    expect(back.map((b) => `${b.provider}/${b.account}`)).toEqual(['flow/p1']);
  });

  it('never calls a signed-out Google login back from the roster alone', () => {
    // nova, 2026-10-18: Google listed sixteen full jars as signed out while the roster read them ready.
    const latest = [
      { provider: 'gemini', account: 'p9', state: 'signed_out', checkedAt: new Date(now - 3_600_000) },
      { provider: 'chatgpt', account: 'p3', state: 'signed_out', checkedAt: new Date(now - 3_600_000) },
    ];
    const back = newlyFine(roster({ gemini: [account('p9')], chatgpt: [account('p3')] }), [], latest);
    expect(back.map((b) => `${b.provider}/${b.account}`)).toEqual(['chatgpt/p3']);
  });

  it('leaves a flag in place while Flow still benches it', () => {
    const latest = [{ provider: 'flow', account: 'p1', state: 'flagged', checkedAt: new Date(now) }];
    expect(newlyFine(roster({ flow: [account('p1')] }), [{ account: 'p1', state: 'flagged' }], latest)).toEqual([]);
  });
});

describe('the watch loop', () => {
  it('records each newly bad account once and reports them together, at most every five minutes', async () => {
    const rows: Array<Record<string, unknown>> = [];
    const http = {
      request: vi.fn(async (url: string) => {
        const body = url.endsWith('/admin/sessions/accounts')
          ? roster({ flow: [account('p2', { signed_out: true })] })
          : { accounts: [] };
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) };
      }),
    };
    const prisma = {
      accountCheck: {
        findMany: vi.fn(async () => rows.map((r) => ({ provider: r['provider'], account: r['account'], state: r['state'], checkedAt: new Date(now) }))),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => void rows.push(data)),
      },
    };
    const vault = { list: vi.fn(async () => [{ id: 'gw', name: 'Gateway' }]), resolve: vi.fn(async () => ({ baseUrl: 'http://gateway:8000', apiKey: 'k' })) };
    const reported: string[][] = [];
    const watch = createAccountWatch({ prisma: prisma as never, vault: vault as never, http: http as never, report: async (p) => void reported.push(p.map((x) => x.account)) });

    expect(watch.tick(new Date(now))).toBe(true);
    await vi.waitFor(() => expect(reported).toEqual([['p2']]));
    expect(String(rows[0]!['runId'])).toMatch(/^live-/);
    expect(watch.tick(new Date(now + 60_000))).toBe(false);
    expect(watch.tick(new Date(now + 5 * 60_000))).toBe(true);
    await vi.waitFor(() => expect(http.request).toHaveBeenCalledTimes(4));
    expect(rows).toHaveLength(1);
    expect(reported).toHaveLength(1);
  });
});

describe('flowCapacityLow', () => {
  const row = (account: string, usable: boolean, state = 'ready') => ({ account, usable, state });
  const roster = {
    providers: {
      flow: {
        accounts: [
          { id: 'b', email: 'b@x', ready: false, detail: 'Could not start the Flow browser: Target page, context or browser has been closed\nBrowser logs:' },
        ],
      },
    },
  } as unknown as GatewayRoster;

  it('fires with work waiting and a quarter or fewer of the accounts usable, naming why the rest are out', () => {
    const accounts = [row('a', true), row('b', false), row('c', false), row('d', false), row('e', false)];
    const low = flowCapacityLow({ usable_accounts: 1, queued: 5, accounts }, roster);
    expect(low).toMatchObject({ usable: 1, total: 5, queued: 5 });
    expect(low?.unusable).toHaveLength(4);
    expect(low?.unusable[0]).toEqual({ account: 'b', email: 'b@x', reason: 'Could not start the Flow browser: Target page, context or browser has been closed' });
  });

  it('is quiet with nothing waiting, or enough accounts usable', () => {
    const accounts = [row('a', true), row('b', true), row('c', false), row('d', false)];
    expect(flowCapacityLow({ usable_accounts: 1, queued: 0, accounts }, roster)).toBeNull();
    expect(flowCapacityLow({ usable_accounts: 2, queued: 3, accounts }, roster)).toBeNull();
  });

  it('does not count accounts Flow benched — those wait out a day by design', () => {
    const accounts = [row('a', true), row('b', false, 'flagged'), row('c', false, 'flagged'), row('d', false, 'flagged')];
    expect(flowCapacityLow({ usable_accounts: 1, queued: 2, accounts }, roster)).toMatchObject({ usable: 1, total: 1 });
  });
});
