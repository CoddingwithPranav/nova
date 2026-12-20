import { describe, expect, it } from 'vitest';
import {
  afterOutcome,
  autoFor,
  DEFAULT_RECOVERY_SETTINGS,
  isDue,
  lightOf,
  outcomeOfVerdict,
  recoveryNote,
  type RecoveryRecordLike,
} from './account-recovery.js';
import { accountStatusOf, accountStatusRows } from './gateway-accounts.js';
import { keysToInvalidate } from './live-keys.js';
import { resolveLabSettings } from './lab-settings.js';
import type { GatewayRoster } from './gateway.js';

const settings = DEFAULT_RECOVERY_SETTINGS;
const NOW = Date.parse('2026-10-02T10:00:00Z');

function record(over: Partial<RecoveryRecordLike> = {}): RecoveryRecordLike {
  return {
    credentialId: 'cred',
    provider: 'chatgpt',
    account: 'a',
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

describe('the switch', () => {
  it('is on for a provider nobody turned off', () => {
    // A channel connected later must recover without anyone turning it on.
    expect(autoFor(settings, 'gemini', undefined)).toBe(true);
  });

  it('follows the provider switch, and an account override beats it', () => {
    const off = { ...settings, auto: { flow: false } };
    expect(autoFor(off, 'flow', undefined)).toBe(false);
    expect(autoFor(off, 'flow', { auto: true })).toBe(true);
    expect(autoFor(settings, 'flow', { auto: false })).toBe(false);
  });

  it('never applies to a provider it cannot recover', () => {
    expect(autoFor(settings, 'qwen', { auto: true })).toBe(false);
  });
});

describe('the light', () => {
  it('is green for anything that waits itself out', () => {
    for (const standing of ['ready', 'busy', 'cooling']) expect(lightOf(standing, true, undefined)).toBe('green');
  });

  it('is yellow while the lab is trying, red once it stopped or may not try', () => {
    expect(lightOf('signed_out', true, record())).toBe('yellow');
    expect(lightOf('flagged', true, record({ state: 'waiting' }))).toBe('yellow');
    expect(lightOf('signed_out', true, record({ state: 'needs_person' }))).toBe('red');
    expect(lightOf('signed_out', false, undefined)).toBe('red');
  });
});

describe('after a try', () => {
  it('a recovery resets the attempts', () => {
    const next = afterOutcome(record({ attempts: 2 }), { result: 'recovered', step: 'home', detail: 'ok' }, settings, NOW);
    expect(next).toMatchObject({ state: 'recovered', attempts: 0, nextAttemptAt: null });
  });

  it('a failure backs off, and the last allowed failure hands it to a person', () => {
    const first = afterOutcome(record(), { result: 'failed', step: 'login', detail: 'no button' }, settings, NOW);
    expect(first.state).toBe('pending');
    expect(Date.parse(first.nextAttemptAt!) - NOW).toBe(15 * 60_000);
    const second = afterOutcome(record({ attempts: 1 }), { result: 'failed', step: 'login', detail: 'no button' }, settings, NOW);
    expect(Date.parse(second.nextAttemptAt!) - NOW).toBe(60 * 60_000);
    const last = afterOutcome(record({ attempts: 2 }), { result: 'failed', step: 'login', detail: 'no button' }, settings, NOW);
    expect(last).toMatchObject({ state: 'needs_person', attempts: 3, nextAttemptAt: null });
    expect(last.lastDetail).toContain('Checked 3 times');
  });

  it('a password page is a person at once, whatever the attempts', () => {
    const next = afterOutcome(record(), { result: 'needs_person', step: 'google', detail: 'Google asked for the password' }, settings, NOW);
    expect(next.state).toBe('needs_person');
  });

  it('a busy gateway is not counted as a try', () => {
    const next = afterOutcome(record({ attempts: 1 }), { result: 'busy', step: 'gate', detail: 'rendering' }, settings, NOW);
    expect(next).toMatchObject({ state: 'pending', attempts: 1 });
  });

  it('a flagged Flow account is looked at again when its bench lifts', () => {
    const until = NOW / 1000 + 3 * 3600;
    const next = afterOutcome(record({ provider: 'flow' }), { result: 'waiting', step: 'provider', detail: 'warm', flagged_until: until }, settings, NOW);
    expect(next.state).toBe('waiting');
    expect(Date.parse(next.nextAttemptAt!)).toBe(until * 1000);
  });
});

describe('a probe verdict', () => {
  it('a confirmed sign-out or a missing project is a person at once; a page that would not load is re-checked', () => {
    expect(outcomeOfVerdict('ok', null).result).toBe('recovered');
    expect(outcomeOfVerdict('signed_out', 'login page').result).toBe('needs_person');
    expect(outcomeOfVerdict('no_project', null).result).toBe('needs_person');
    expect(outcomeOfVerdict('page', 'timeout').result).toBe('failed');
    expect(outcomeOfVerdict('busy', null).result).toBe('busy');
  });
});

describe('due', () => {
  it('only a problem, with auto on, past its time, not handed over', () => {
    expect(isDue('signed_out', true, undefined, NOW)).toBe(true);
    expect(isDue('ready', true, undefined, NOW)).toBe(false);
    expect(isDue('signed_out', false, undefined, NOW)).toBe(false);
    expect(isDue('signed_out', true, record({ state: 'needs_person' }), NOW)).toBe(false);
    expect(isDue('signed_out', true, record({ nextAttemptAt: new Date(NOW + 60_000).toISOString() }), NOW)).toBe(false);
  });

});

describe('the status rows', () => {
  const roster = {
    providers: {
      chatgpt: { label: 'ChatGPT', loaded: true, runtime: true, accounts: [{ id: 'a', ready: false, signed_out: true }, { id: 'b', ready: true }] },
      qwen: { label: 'Qwen', loaded: true, runtime: true, accounts: [{ id: 'default', ready: false, signed_out: true }] },
    },
  } as unknown as GatewayRoster;

  it('carries the light, and counts only red as needing a person', () => {
    const rows = accountStatusRows('cred', roster, [], [], NOW, { settings, records: [record({ account: 'a', attempts: 1 })] });
    const a = rows.find((r) => r.account === 'a')!;
    expect(a).toMatchObject({ state: 'signed_out', light: 'yellow', auto: true, recoverable: true });
    expect(a.recoveryNote).toContain('Re-check 2 of 3');
    // Qwen cannot be recovered by the lab: a signed-out Qwen is a person's at once.
    expect(rows.find((r) => r.provider === 'qwen')).toMatchObject({ light: 'red', recoverable: false });
    const status = accountStatusOf(rows, [], NOW);
    expect(status.lights).toEqual({ red: 1, yellow: 1, green: 1 });
    expect(status.needing).toBe(1);
    expect(status.rows[0]!.light).toBe('red');
  });

  it('says why a stopped recovery stopped', () => {
    const stopped = record({ account: 'a', state: 'needs_person', lastDetail: 'Google asked for the password' });
    const row = accountStatusRows('cred', roster, [], [], NOW, { settings, records: [stopped] }).find((r) => r.account === 'a')!;
    expect(row.light).toBe('red');
    expect(recoveryNote(row.light, row.auto, stopped, settings)).toBe('Needs you: Google asked for the password');
  });
});

describe('the setting', () => {
  it('drops a mangled entry rather than the section', () => {
    const resolved = resolveLabSettings([{ key: 'recovery', value: { auto: { flow: false, gemini: 'yes' }, maxAttempts: 99 } }]);
    expect(resolved.recovery).toEqual({ auto: { flow: false }, maxAttempts: 3, backoffMinutes: [15, 60, 240] });
  });
});

it('an account event refreshes every account surface', () => {
  expect(keysToInvalidate(['account.status'])).toEqual(expect.arrayContaining(['gateway']));
});
