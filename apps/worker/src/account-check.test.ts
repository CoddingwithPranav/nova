import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_GENERATION_SETTINGS } from '@homelab/shared';
import type { HttpClient } from '@homelab/tool-sdk';
import { createAccountChecker, type AccountProblem } from './account-check.js';

const json = (body: unknown, status = 200) => ({ status, statusText: '', headers: {}, url: '', redirects: [], durationMs: 1, body: Buffer.from(JSON.stringify(body)) });

function setup(lastCheck: Date | null, probe?: (provider: string) => ReturnType<typeof json>) {
  const rows: Array<Record<string, unknown>> = [];
  const probes: string[] = [];
  const http: HttpClient = {
    request: vi.fn(async (url: string, init?: { body?: unknown }) => {
      if (url.endsWith('/admin/sessions/accounts')) {
        return json({ providers: { flow: { label: 'Flow', loaded: true, runtime: true, accounts: [{ id: 'f1', email: 'a@x', ready: true, signed_out: false, cooling: false, suspended: false }, { id: 'f2', email: 'b@x', ready: true, signed_out: false, cooling: false, suspended: false }] }, gemini: { label: 'Gemini', loaded: true, runtime: false, accounts: [{ id: 'g1', email: 'a@x', ready: true, signed_out: false, cooling: false, suspended: false }] } }, imported: [] });
      }
      if (url.endsWith('/flow/v1/limits')) return json({ accounts: [{ account: 'f2', state: 'flagged', flagged_until: '2026-09-29T00:00:00Z' }] });
      if (url.endsWith('/admin/sessions/probe')) {
        const body = JSON.parse(String(init?.body)) as { provider: string; account: string };
        probes.push(`${body.provider}/${body.account}`);
        if (probe) return probe(body.provider);
        return json(body.provider === 'gemini' ? { verdict: 'signed_out', detail: 'cookies have expired' } : { verdict: 'ok' });
      }
      return json({}, 404);
    }),
  };
  const prisma = {
    accountCheck: {
      findFirst: vi.fn(async () => (lastCheck ? { checkedAt: lastCheck } : null)),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        rows.push(data);
        return data;
      }),
    },
  };
  const vault = { list: vi.fn(async () => [{ id: 'gw', name: 'Gateway' }]), resolve: vi.fn(async () => ({ baseUrl: 'http://gateway:8000', apiKey: 'k' })) };
  const reported: AccountProblem[][] = [];
  const checker = createAccountChecker({
    prisma: prisma as never,
    vault: vault as never,
    http,
    report: async (problems) => {
      reported.push(problems);
    },
    sleep: async () => undefined,
    random: () => 0.5,
  });
  return { checker, rows, probes, reported, prisma };
}

// 01:10 in Asia/Kolkata.
const atOne = new Date('2026-09-27T19:40:00Z');

describe('the nightly account check', () => {
  it('waits for its hour', async () => {
    const { checker } = setup(null);
    expect(await checker.tick(DEFAULT_GENERATION_SETTINGS, new Date('2026-09-28T06:00:00Z'))).toBe(false);
  });

  it('walks every account once, cheapest first, reads flags instead of probing them, and reports the problems', async () => {
    const { checker, rows, probes, reported } = setup(null);
    expect(await checker.tick(DEFAULT_GENERATION_SETTINGS, atOne)).toBe(true);
    await vi.waitFor(() => expect(checker.running).toBe(false));
    expect(probes).toEqual(['gemini/g1', 'flow/f1']);
    expect(rows.map((r) => `${r['provider']}/${r['account']}:${r['state']}`)).toEqual(['_run/_run:started', 'gemini/g1:signed_out', 'flow/f1:ok', 'flow/f2:flagged']);
    expect(reported[0]?.map((p) => `${p.account}:${p.state}`)).toEqual(['g1:signed_out', 'f2:flagged']);
  });

  it('runs once a night, even after a pass that died', async () => {
    const { checker } = setup(new Date(atOne.getTime() - 30 * 60_000));
    expect(await checker.tick(DEFAULT_GENERATION_SETTINGS, atOne)).toBe(false);
  });

  it('reads only a pass marker, so a Check now does not cancel the night', async () => {
    const { checker, prisma } = setup(null);
    await checker.tick(DEFAULT_GENERATION_SETTINGS, atOne);
    expect(prisma.accountCheck.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { provider: '_run' } }));
  });

  it('does nothing when switched off', async () => {
    const { checker } = setup(null);
    expect(await checker.tick({ ...DEFAULT_GENERATION_SETTINGS, accountCheckEnabled: false }, atOne)).toBe(false);
  });

  it('ends the pass when the gateway stops answering, blaming no account', async () => {
    const { checker, rows, probes } = setup(null, () => {
      throw new Error('Could not reach gateway:8000: getaddrinfo ENOTFOUND gateway');
    });
    await checker.tick(DEFAULT_GENERATION_SETTINGS, atOne);
    await vi.waitFor(() => expect(checker.running).toBe(false));
    expect(probes).toEqual(['gemini/g1']);
    expect(rows.map((r) => r['provider'])).toEqual(['_run']);
  });

  it('records nothing for a check that ran out of time', async () => {
    const { checker, rows } = setup(null, () => json({ verdict: 'error', detail: 'The check did not finish in 75 s.' }));
    await checker.tick(DEFAULT_GENERATION_SETTINGS, atOne);
    await vi.waitFor(() => expect(checker.running).toBe(false));
    expect(rows.map((r) => `${r['provider']}/${r['account']}`)).toEqual(['_run/_run', 'flow/f2']);
  });
});
