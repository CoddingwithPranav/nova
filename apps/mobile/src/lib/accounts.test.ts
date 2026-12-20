import type { GatewayAccount, GatewayRoster } from '@homelab/shared';

import { accountRows, autoChoiceOf, autoValueOf, isAccountEvent, lightOfRow, lightTone, needingCount, providerSwitches, withProviderAuto } from './accounts';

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
const at = (msAgo: number) => new Date(now - msAgo).toISOString();

describe('the accounts list and its count', () => {
  it('counts an account a Flow run found signed out, though no check says so', () => {
    const rows = accountRows(roster({ flow: [account('p1'), account('p2', { signed_out: true })] }), [], [], now);
    expect(rows.map((r) => `${r.account}:${r.state}`)).toEqual(['p2:signed_out', 'p1:ready']);
    // Automatic checks are on by default, so the lab re-checks it first: yellow, not yet a person's.
    expect(rows[0]!.light).toBe('yellow');
    expect(needingCount(rows)).toBe(0);
  });

  it('turns a row green the moment a sign-in is recorded, over a stale roster flag', () => {
    const stale = roster({ chatgpt: [account('p15', { signed_out: true })] });
    const rows = accountRows(stale, [], [{ provider: 'chatgpt', account: 'p15', state: 'signed_in', detail: null, checkedAt: at(60_000) }], now);
    expect(rows[0]).toMatchObject({ state: 'ready' });
    expect(rows[0]!.note).toMatch(/^Signed in/);
  });

  it('uses the newest check, not the first in the list', () => {
    const rows = accountRows(
      roster({ chatgpt: [account('p15')] }),
      [],
      [
        { provider: 'chatgpt', account: 'p15', state: 'signed_out', detail: null, checkedAt: at(3_600_000) },
        { provider: 'chatgpt', account: 'p15', state: 'ok', detail: null, checkedAt: at(30 * 60_000) },
      ],
      now,
    );
    expect(rows[0]!.state).toBe('ready');
  });

  it('shows a flag with its reason and when it lifts', () => {
    const rows = accountRows(
      roster({ flow: [account('p1')] }),
      [{ account: 'p1', state: 'flagged', flagged_until: '2026-09-29T09:00:00Z', flag_reason: 'unusual activity', today: 3 }],
      [],
      now,
    );
    expect(rows[0]).toMatchObject({ state: 'flagged', today: 3, flaggedUntil: '2026-09-29T09:00:00Z' });
    expect(rows[0]!.note).toContain('unusual activity');
  });
});

describe('lights and switches', () => {
  it('counts only red rows as needing a person', () => {
    const rows = [
      { state: 'signed_out', light: 'yellow' },
      { state: 'signed_out', light: 'red' },
      { state: 'ready', light: 'green' },
    ] as unknown as Parameters<typeof needingCount>[0];
    expect(needingCount(rows)).toBe(1);
  });

  it('reads a row from an older API by its standing', () => {
    expect(lightOfRow({ state: 'signed_out' })).toBe('red');
    expect(lightOfRow({ state: 'cooling' })).toBe('green');
  });

  it('colours each light with a theme state', () => {
    expect([lightTone('green'), lightTone('yellow'), lightTone('red')]).toEqual(['completed', 'queued', 'failed']);
  });

  it('turns the override into the three choices and back', () => {
    for (const value of [true, false, null]) expect(autoValueOf(autoChoiceOf(value))).toBe(value);
    expect(autoChoiceOf(undefined)).toBe('default');
  });

  it('shows every provider on unless it was switched off, and saves the whole map', () => {
    const settings = { auto: { gemini: false }, maxAttempts: 3, backoffMinutes: [15] };
    expect(providerSwitches(settings).map((s) => `${s.provider}:${s.on}`)).toEqual(['flow:true', 'gemini:false', 'chatgpt:true']);
    expect(withProviderAuto(settings, 'flow', false)).toEqual({ gemini: false, flow: false });
  });

  it('knows an account event', () => {
    expect(isAccountEvent({ type: 'account.status', account: 'a' })).toBe(true);
    expect(isAccountEvent({ type: 'job.status' })).toBe(false);
    expect(isAccountEvent(null)).toBe(false);
  });
});
