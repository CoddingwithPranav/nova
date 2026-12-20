import { describe, expect, it } from 'vitest';
import type { GatewayAccount, GatewayRoster } from './gateway.js';
import { accountStatusOf, accountStatusRows, everyAccountQueue, providerSignInQueue, signedInProviders, signInQueue } from './gateway-accounts.js';
import { DEFAULT_RECOVERY_SETTINGS } from './account-recovery.js';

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
const rows = (...args: Parameters<typeof accountStatusRows> extends [string, ...infer R] ? R : never) => accountStatusRows('cred', ...args);

describe('one account status for every surface', () => {
  it('counts an account a run found signed out, and offers a sign-in', () => {
    const status = accountStatusOf(rows(roster({ flow: [account('p1'), account('p2', { signed_out: true })] }), [], [], now), [], now);
    expect(status.rows.map((r) => `${r.account}:${r.state}:${r.fix}`)).toEqual(['p2:signed_out:sign_in', 'p1:ready:none']);
    // Auto-recovery is on by default, so the lab is on it (yellow), not yet a person's.
    expect(status.rows[0]!.light).toBe('yellow');
    expect(status.needing).toBe(0);
    // With Auto off it is a person's at once.
    const off = { settings: { ...DEFAULT_RECOVERY_SETTINGS, auto: { flow: false } }, records: [] };
    const manual = accountStatusOf(accountStatusRows('cred', roster({ flow: [account('p2', { signed_out: true })] }), [], [], now, off), [], now);
    expect(manual.needing).toBe(1);
  });

  it('reads an expiry in the detail as signed out, though every flag reads healthy', () => {
    const [row] = rows(roster({ gemini: [account('g1', { detail: 'UNAUTHENTICATED - cookies have expired' })] }), [], [], now);
    expect(row).toMatchObject({ state: 'signed_out', fix: 'sign_in' });
  });

  it('shows a Flow flag with its reason, when it lifts, and Unflag as the fix — never "resting"', () => {
    const [row] = rows(roster({ flow: [account('p1', { cooling: true })] }), [{ account: 'p1', state: 'flagged', usable: false, flagged_until: '2026-09-29T09:00:00Z', flag_reason: 'unusual activity', today: 3 }], [], now);
    expect(row).toMatchObject({ state: 'flagged', fix: 'unflag', today: 3, until: '2026-09-29T09:00:00Z' });
    expect(row!.note).toContain('unusual activity');
  });

  it('keeps a cooling account apart from a signed-out one, and does not count it as needing a person', () => {
    const status = accountStatusOf(rows(roster({ chatgpt: [account('c1', { cooling: true, ready: false })] }), [], [], now), [], now);
    expect(status.rows[0]).toMatchObject({ state: 'cooling', fix: 'none' });
    expect(status.needing).toBe(0);
  });

  it('turns green the moment a sign-in or unflag is recorded, over a stale verdict', () => {
    const stale = roster({ chatgpt: [account('p15', { signed_out: true, verdict: 'signed_out' })] });
    const [row] = rows(stale, [], [{ provider: 'chatgpt', account: 'p15', state: 'signed_in', detail: null, checkedAt: at(60_000) }], now);
    expect(row).toMatchObject({ state: 'ready' });
    expect(row!.note).toMatch(/^Signed in/);
  });

  it('uses the newest check, not the first in the list', () => {
    const [row] = rows(
      roster({ chatgpt: [account('p15')] }),
      [],
      [
        { provider: 'chatgpt', account: 'p15', state: 'signed_out', detail: null, checkedAt: at(3_600_000) },
        { provider: 'chatgpt', account: 'p15', state: 'ok', detail: null, checkedAt: at(30 * 60_000) },
      ],
      now,
    );
    expect(row!.state).toBe('ready');
  });

  it('points a missing Flow project at Open Flow', () => {
    const [row] = rows(roster({ flow: [account('p1')] }), [], [{ provider: 'flow', account: 'p1', state: 'no_project', detail: null, checkedAt: at(3_600_000) }], now);
    expect(row).toMatchObject({ state: 'problem', fix: 'open_flow' });
  });
});

describe('the newest evidence wins (2026-10-18)', () => {
  const unauth = 'UNAUTHENTICATED - Session is not authenticated or cookies have expired.';
  const secs = (msAgo: number) => (now - msAgo) / 1000;

  it('lets a passing check newer than the complaint win, however old the check', () => {
    const [row] = rows(
      roster({ chatgpt: [account('c1', { detail: unauth, detail_at: secs(5 * 3_600_000) })] }),
      [],
      [{ provider: 'chatgpt', account: 'c1', state: 'ok', detail: null, checkedAt: at(3 * 3_600_000) }],
      now,
    );
    expect(row!.state).toBe('ready');
  });

  it('keeps a complaint seen after the passing check', () => {
    const [row] = rows(
      roster({ chatgpt: [account('c1', { detail: unauth, detail_at: secs(60_000) })] }),
      [],
      [{ provider: 'chatgpt', account: 'c1', state: 'ok', detail: null, checkedAt: at(3_600_000) }],
      now,
    );
    expect(row).toMatchObject({ state: 'signed_out', fix: 'sign_in' });
  });

  it('calls a browser that never started "not checked", never "not ready"', () => {
    const [row] = rows(roster({ facebook: [account('f1', { ready: false, started: false })] }), [], [], now);
    expect(row).toMatchObject({ state: 'ready', verified: false, light: 'green' });
  });
});

describe('work that succeeded is a passing check', () => {
  it('verifies an account a render just finished on, with no check recorded', () => {
    const [row] = rows(roster({ flow: [account('p1', { ok_at: (now - 10 * 60_000) / 1000 })] }), [], [], now);
    expect(row).toMatchObject({ state: 'ready', verified: true, note: 'Worked 10m ago' });
  });

  it('outranks an older failed check', () => {
    const [row] = rows(
      roster({ flow: [account('p1', { ok_at: (now - 60_000) / 1000 })] }),
      [],
      [{ provider: 'flow', account: 'p1', state: 'page', detail: 'Would not load', checkedAt: at(3_600_000) }],
      now,
    );
    expect(row!.state).toBe('ready');
  });
});

describe('a cached recovery is not a check', () => {
  it('leaves a row the live watch called "Working again." unverified, and lends it to nobody', () => {
    const out = rows(
      roster({ flow: [account('p9')], gemini: [account('p9', { detail: 'UNAUTHENTICATED - cookies have expired' })] }),
      [],
      [{ provider: 'flow', account: 'p9', state: 'ok', detail: 'Working again.', checkedAt: at(60_000) }],
      now,
    );
    expect(out.find((row) => row.provider === 'flow')!.verified).toBe(false);
    expect(out.find((row) => row.provider === 'gemini')!.state).toBe('signed_out');
  });
});

describe('one Google login, one verdict (2026-10-18)', () => {
  const unauth = 'UNAUTHENTICATED - Session is not authenticated or cookies have expired.';
  const flowOk = { provider: 'flow', account: 'p2', state: 'ok', detail: null, checkedAt: at(2 * 3_600_000) };

  it('does not ask for a sign-in when only Gemini refuses a login Flow works on', () => {
    const out = rows(roster({ flow: [account('p2')], gemini: [account('p2', { detail: unauth })] }), [], [flowOk], now);
    const gemini = out.find((row) => row.provider === 'gemini')!;
    expect(gemini).toMatchObject({ state: 'cooling', fix: 'none', light: 'green' });
    expect(gemini.note).toMatch(/Google login works \(Flow/);
  });

  it('verifies the other Google rows from one passing check', () => {
    const out = rows(roster({ flow: [account('p2')], youtube: [account('p2', { ready: false, started: false })] }), [], [flowOk], now);
    expect(out.find((row) => row.provider === 'youtube')).toMatchObject({ state: 'ready', verified: true });
  });

  it('still says signed out when Flow itself is signed out', () => {
    const out = rows(
      roster({ flow: [account('p2', { signed_out: true })], gemini: [account('p2', { detail: unauth })] }),
      [],
      [{ provider: 'gemini', account: 'p2', state: 'ok', detail: null, checkedAt: at(26 * 3_600_000) }],
      now,
    );
    expect(out.map((row) => `${row.provider}:${row.state}`).sort()).toEqual(['flow:signed_out', 'gemini:signed_out']);
  });

  it('does not lend a login to another profile', () => {
    const out = rows(roster({ flow: [account('p1')], gemini: [account('p2', { detail: unauth })] }), [], [{ ...flowOk, account: 'p1' }], now);
    expect(out.find((row) => row.provider === 'gemini')!.state).toBe('signed_out');
  });
});

describe('what an account cannot make', () => {
  it('rides on its row for both screens, and is empty for every other account', () => {
    const gap = { kind: 'image', since: '2026-10-03T13:24:28+00:00', detail: 'Gemini did not invoke its image generation tool.' };
    const out = rows(roster({ gemini: [account('p7', { missing: [gap] }), account('p10')] }), [], [], now);
    expect(out.find((row) => row.account === 'p7')?.missing).toEqual([gap]);
    expect(out.find((row) => row.account === 'p10')?.missing).toEqual([]);
  });
});

describe('what a finished sign-in proves', () => {
  const served = ['flow', 'gemini', 'youtube', 'chatgpt', 'qwen', 'facebook', 'tiktok-ads'];
  it('is the provider it was opened for, and nothing else in the jar', () => {
    expect(signedInProviders('facebook', served)).toEqual(['facebook']);
  });
  it('is the whole Google login for a Google provider', () => {
    expect(signedInProviders('gemini', served)).toEqual(['flow', 'gemini', 'youtube']);
  });
  it('is nothing when the jar does not serve it', () => {
    expect(signedInProviders('facebook', ['chatgpt'])).toEqual([]);
  });
});

describe('the sign-in queue', () => {
  it('lists each signed-out profile once per login, Google first, by name', () => {
    const unauth = 'UNAUTHENTICATED - cookies have expired';
    const out = rows(
      roster({
        flow: [account('p2', { signed_out: true, label: 'b@x' }), account('p1', { signed_out: true, label: 'a@x' }), account('p3')],
        gemini: [account('p2', { detail: unauth, label: 'b@x' })],
        chatgpt: [account('p2', { signed_out: true, label: 'b@x' })],
      }),
      [],
      [],
      now,
    );
    expect(signInQueue(out).map((item) => `${item.provider}/${item.account}`)).toEqual(['flow/p1', 'flow/p2', 'chatgpt/p2']);
  });

  it('is empty when nobody needs a sign-in', () => {
    expect(signInQueue(rows(roster({ flow: [account('p1')] }), [], [], now))).toEqual([]);
  });
});

describe('signing one provider\'s accounts in, one after another', () => {
  it('lists only that provider\'s accounts, the ones needing a sign-in first', () => {
    const status = rows(
      roster({
        facebook: [account('p5', { label: 'e@x' }), account('p1', { signed_out: true, label: 'z@x' }), account('p3', { label: 'c@x' })],
        flow: [account('p9', { signed_out: true })],
      }),
      [],
      [],
      now,
    );
    expect(providerSignInQueue('facebook', 'cred', status).map((item) => item.account)).toEqual(['p1', 'p3', 'p5']);
  });

  it('lists a Google login once per profile', () => {
    const status = rows(roster({ flow: [account('p2')], gemini: [account('p2')], youtube: [account('p2')] }), [], [], now);
    expect(providerSignInQueue('gemini', 'cred', status).map((item) => item.account)).toEqual(['p2']);
  });
});

describe('every account, one by one', () => {
  it('goes profile by profile: the Google login once, Qwen on every Gmail profile, then the rest', () => {
    const status = rows(
      roster({
        flow: [account('p1', { label: 'a@x' }), account('p2', { signed_out: true, label: 'b@x' })],
        gemini: [account('p1', { label: 'a@x' }), account('p2', { label: 'b@x' })],
        youtube: [account('p1', { label: 'a@x' })],
        chatgpt: [account('p1', { label: 'a@x' })],
        qwen: [account('default', { signed_out: true })],
        facebook: [account('p3', { label: 'fb@x' })],
        'tiktok-ads': [account('p1', { signed_out: true, label: 'a@x' }), account('p4', { signed_out: true })],
      }),
      [],
      [],
      now,
    );
    expect(everyAccountQueue('cred', status).map((item) => `${item.provider}/${item.account}`)).toEqual([
      'flow/p2',
      'qwen/p2',
      'flow/p1',
      'qwen/p1',
      'chatgpt/p1',
      'facebook/p3',
    ]);
  });
});
