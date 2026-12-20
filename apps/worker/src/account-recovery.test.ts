import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RECOVERY_SETTINGS,
  type AccountStatusRow,
  type PlatformEvent,
  type RecoveryRecordLike,
} from '@homelab/shared';
import { createAccountRecovery, planChecks, unwatched, type CheckSource, type RecoveryStore } from './account-recovery.js';

const NOW = Date.parse('2026-10-02T10:00:00Z');
const settings = DEFAULT_RECOVERY_SETTINGS;

function row(account: string, over: Partial<AccountStatusRow> = {}): AccountStatusRow {
  return {
    credentialId: 'gw',
    provider: 'chatgpt',
    account,
    name: account,
    state: 'ready',
    fix: 'none',
    note: '',
    today: null,
    until: null,
    checkedAt: null,
    verified: false,
    light: 'green',
    auto: true,
    autoOverride: null,
    recoverable: true,
    recoveryNote: null,
    recovery: null,
    missing: [],
    ...over,
  };
}

function record(account: string, over: Partial<RecoveryRecordLike> = {}): RecoveryRecordLike {
  return {
    credentialId: 'gw',
    provider: 'chatgpt',
    account,
    auto: null,
    state: 'pending',
    attempts: 0,
    nextAttemptAt: null,
    lastAttemptAt: null,
    lastStep: null,
    lastDetail: null,
    recoveredAt: null,
    ...over,
  };
}

describe('planChecks', () => {
  it('re-checks a problem that is due, the one tried longest ago first', () => {
    const plan = planChecks(
      [row('a', { state: 'problem', light: 'yellow' }), row('b', { state: 'signed_out', light: 'yellow' })],
      [record('a', { lastAttemptAt: new Date(NOW - 60_000).toISOString() }), record('b', { lastAttemptAt: new Date(NOW - 3_600_000).toISOString() })],
      NOW,
    );
    expect(plan.probe?.account).toBe('b');
  });

  it('leaves alone what is not due, handed to a person, already running, or switched off', () => {
    const plan = planChecks(
      [
        row('later', { state: 'problem' }),
        row('person', { state: 'signed_out' }),
        row('running', { state: 'problem' }),
        row('off', { state: 'problem', auto: false }),
        row('qwen', { state: 'signed_out', provider: 'qwen', recoverable: false }),
      ],
      [
        record('later', { nextAttemptAt: new Date(NOW + 60_000).toISOString() }),
        record('person', { state: 'needs_person' }),
        record('running', { state: 'running', lastAttemptAt: new Date(NOW - 60_000).toISOString() }),
      ],
      NOW,
    );
    expect(plan.probe).toBeNull();
    expect(plan.changes).toEqual([]);
  });

  it('picks up a check a restart abandoned', () => {
    const plan = planChecks([row('a', { state: 'problem' })], [record('a', { state: 'running', lastAttemptAt: new Date(NOW - 11 * 60_000).toISOString() })], NOW);
    expect(plan.probe?.account).toBe('a');
  });

  it('never probes a flagged Flow account — it waits for the bench to lift', () => {
    const until = new Date(NOW + 5 * 3_600_000).toISOString();
    const plan = planChecks([row('f', { provider: 'flow', state: 'flagged', until })], [], NOW);
    expect(plan.probe).toBeNull();
    expect(plan.changes).toEqual([{ provider: 'flow', account: 'f', data: expect.objectContaining({ state: 'waiting', nextAttemptAt: until }) }]);
    // Said once: the next tick with the same bench changes nothing.
    const again = planChecks([row('f', { provider: 'flow', state: 'flagged', until })], [record('f', { provider: 'flow', state: 'waiting', nextAttemptAt: until })], NOW);
    expect(again.changes).toEqual([]);
  });

  it('settles a record once its account works again, so the next problem starts afresh', () => {
    const plan = planChecks([row('a')], [record('a', { state: 'needs_person', attempts: 3 })], NOW);
    expect(plan.changes[0]).toMatchObject({ account: 'a', data: { state: 'recovered', attempts: 0 } });
    expect(planChecks([row('a')], [record('a', { state: 'recovered' })], NOW).changes).toEqual([]);
  });
});

function harness(rows: AccountStatusRow[], probe: CheckSource['probe'], opts: { idle?: boolean } = {}) {
  const saved = new Map<string, RecoveryRecordLike>();
  const key = (p: string, a: string) => `${p}/${a}`;
  const store: RecoveryStore = {
    list: async () => [...saved.values()],
    save: async (credentialId, provider, account, data) => {
      const current = saved.get(key(provider, account)) ?? record(account, { provider, state: 'idle' });
      saved.set(key(provider, account), { ...current, ...data, credentialId });
    },
  };
  const checks: Array<{ account: string; verdict: string }> = [];
  const source: CheckSource = {
    gateways: async () => [{ id: 'gw', name: 'nova' }],
    rows: async () => rows,
    idle: async () => opts.idle ?? true,
    probe,
    recordCheck: async (_id, _provider, account, verdict) => {
      checks.push({ account, verdict });
    },
  };
  const events: PlatformEvent[] = [];
  const notify = vi.fn(async (_row: AccountStatusRow, _detail: string) => undefined);
  const recovery = createAccountRecovery({ store, source, publish: async (e) => void events.push(e), notify });
  return { recovery, saved, checks, events, notify };
}

describe('a tick', () => {
  it('a re-check that finds it working puts it back, records the check, and tells every screen', async () => {
    const h = harness([row('a', { state: 'problem', light: 'yellow' })], async () => ({ verdict: 'ok' }));
    expect(await h.recovery.tick(settings, NOW)).toBe(true);
    expect(h.saved.get('chatgpt/a')).toMatchObject({ state: 'recovered', attempts: 0 });
    expect(h.checks).toEqual([{ account: 'a', verdict: 'ok' }]);
    expect(h.events.map((e) => (e.type === 'account.status' ? e.state : null))).toEqual(['running', 'recovered']);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('a confirmed sign-out is a person at once, and rings the phone once', async () => {
    const h = harness([row('a', { state: 'signed_out', light: 'yellow' })], async () => ({ verdict: 'signed_out', detail: 'login page' }));
    await h.recovery.tick(settings, NOW);
    expect(h.saved.get('chatgpt/a')).toMatchObject({ state: 'needs_person' });
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]![1]).toContain('Signed out');
  });

  it('a page that would not load is re-checked later with a backoff, then handed over', async () => {
    const failing = async () => ({ verdict: 'page', detail: 'timeout' });
    const h = harness([row('a', { state: 'problem', light: 'yellow' })], failing);
    await h.recovery.tick(settings, NOW);
    expect(h.saved.get('chatgpt/a')).toMatchObject({ state: 'pending', attempts: 1 });
    // Not due yet: nothing happens.
    expect(await h.recovery.tick(settings, NOW + 60_000)).toBe(false);
    await h.recovery.tick(settings, NOW + 16 * 60_000);
    expect(h.saved.get('chatgpt/a')).toMatchObject({ attempts: 2 });
    await h.recovery.tick(settings, NOW + 80 * 60_000);
    expect(h.saved.get('chatgpt/a')).toMatchObject({ state: 'needs_person', attempts: 3 });
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('waits for a quiet gateway — no probe while it is rendering', async () => {
    const probe = vi.fn(async () => ({ verdict: 'ok' }));
    const h = harness([row('a', { state: 'problem' })], probe, { idle: false });
    expect(await h.recovery.tick(settings, NOW)).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it('probes one account per tick', async () => {
    const probe = vi.fn(async () => ({ verdict: 'ok' }));
    const h = harness([row('a', { state: 'problem' }), row('b', { state: 'problem' })], probe);
    await h.recovery.tick(settings, NOW);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('neither a busy account nor a gateway that does not answer is counted as a try', async () => {
    const busy = harness([row('a', { state: 'problem' })], async () => ({ verdict: 'busy' }));
    await busy.recovery.tick(settings, NOW);
    expect(busy.saved.get('chatgpt/a')).toMatchObject({ state: 'pending', attempts: 0 });
    expect(busy.checks).toEqual([]);

    const broken = harness([row('a', { state: 'problem' })], async () => {
      throw new Error('gateway 502');
    });
    expect(await broken.recovery.tick(settings, NOW)).toBe(true);
    // The gateway being away is not the account's fault (nova, 2026-10-17: a
    // restart's ENOTFOUND put working accounts at "needs a person").
    expect(broken.saved.get('chatgpt/a')).toMatchObject({ state: 'pending', attempts: 0, lastDetail: 'gateway 502' });
    expect(broken.checks).toEqual([]);
  });

  it('a check that ran out of time is not a strike', async () => {
    const slow = harness([row('a', { state: 'problem' })], async () => ({ verdict: 'error', detail: 'The check did not finish in 75 s.' }));
    await slow.recovery.tick(settings, NOW);
    expect(slow.saved.get('chatgpt/a')).toMatchObject({ state: 'pending', attempts: 0 });
  });
});

describe('unwatched', () => {
  it('only what no automatic check will look at rings at once', async () => {
    const prisma = {
      labSetting: { findMany: async () => [{ key: 'recovery', value: { auto: { gemini: false } } }] },
      accountRecovery: { findMany: async () => [{ provider: 'chatgpt', account: 'off', auto: false }] },
    } as unknown as Parameters<typeof unwatched>[0];
    const found = await unwatched(prisma, [
      { provider: 'chatgpt', account: 'on' },
      { provider: 'chatgpt', account: 'off' },
      { provider: 'gemini', account: 'g' },
      { provider: 'qwen', account: 'default' },
    ]);
    expect(found.map((p) => `${p.provider}/${p.account}`)).toEqual(['chatgpt/off', 'gemini/g', 'qwen/default']);
  });
});
