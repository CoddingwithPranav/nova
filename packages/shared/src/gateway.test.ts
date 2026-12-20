import { describe, expect, it } from 'vitest';
import { accountCanSignIn, accountNeedsPerson, accountProblemOf, profilesForProvider, type GatewayAccount, type GatewayRoster } from './gateway.js';

/**
 * These are the rows nova actually served, verbatim, on 2026-09-20 — which is
 * the point: the old rule read every one of them as "sign in", and signing in
 * fixed exactly one of them.
 */
const account = (over: Partial<GatewayAccount>): GatewayAccount => ({
  id: 'profile-1',
  ready: true,
  signed_out: false,
  cooling: false,
  suspended: false,
  ...over,
});

describe('what is wrong with a gateway account', () => {
  it('reads a missing Flow project as its own problem, never as a login', () => {
    // 14 of 19 Flow rows. `signed_out: false`, and no login will change it.
    const row = account({
      id: 'xq4oyi7o-profile-11',
      ready: false,
      detail:
        "Account 'xq4oyi7o-profile-11' has no Flow project and one could not be created. Open https://flow.google.com and make a project, or pin one with FLOW_ACCOUNTS.",
    });
    expect(accountProblemOf(row)).toBe('no_project');
    expect(accountNeedsPerson(row)).toBe(true);
    // The whole bug: the button that was offered and could not help.
    expect(accountCanSignIn(row)).toBe(false);
  });

  it('reads an expired cookie as signed out even while every flag says ready', () => {
    // The roster's own contradiction: `state()` does no work, so it reports a
    // dead session as ready and puts the truth in `detail`.
    const row = account({
      id: 'hplfynsr-profile-5',
      ready: true,
      signed_out: false,
      detail: 'UNAUTHENTICATED - Session is not authenticated or cookies have expired. Please check your cookies.',
    });
    expect(accountProblemOf(row)).toBe('signed_out');
    expect(accountCanSignIn(row)).toBe(true);
  });

  it('reads a page that would not load as a page problem', () => {
    const row = account({
      id: 'default-release',
      ready: false,
      detail: 'The Flow prompt box ([contenteditable="true"]) never appeared.',
    });
    expect(accountProblemOf(row)).toBe('page');
    expect(accountCanSignIn(row)).toBe(false);
  });

  it('takes a held browser and a cooldown for work in progress, not faults', () => {
    expect(accountProblemOf(account({ suspended: true, ready: false }))).toBe('busy');
    expect(accountProblemOf(account({ cooling: true, ready: false }))).toBe('cooling');
    expect(accountNeedsPerson(account({ suspended: true, ready: false }))).toBe(false);
    expect(accountNeedsPerson(account({ cooling: true, ready: false }))).toBe(false);
    // Suspended wins over a stale reason: the browser is open *now*.
    expect(accountProblemOf(account({ suspended: true, signed_out: true, detail: 'expired' }))).toBe('busy');
  });

  it('leaves a working account alone', () => {
    const row = account({ id: '9nd11cxy-profile-7', email: 'creator@example.com', started: true });
    expect(accountProblemOf(row)).toBe('ok');
    expect(accountNeedsPerson(row)).toBe(false);
    expect(accountCanSignIn(row)).toBe(false);
  });

  it('still reports a bare not-ready with no reason given', () => {
    // No detail to read, so nothing can be claimed about the cause — but the
    // row must not read as healthy either.
    const row = account({ ready: false });
    expect(accountProblemOf(row)).toBe('error');
    expect(accountNeedsPerson(row)).toBe(true);
    expect(accountCanSignIn(row)).toBe(false);
  });

  it('believes the provider when it says the session is gone', () => {
    expect(accountProblemOf(account({ signed_out: true, ready: false }))).toBe('signed_out');
  });
});

describe('a recorded verdict outranks the cached flags', () => {
  it('believes a probe that found the session gone, whatever the flags say', () => {
    // The roster's fields are computed "without doing any work", so they said
    // ready. The probe opened a page and found otherwise.
    const row = account({ ready: true, signed_out: false, verdict: 'signed_out', detail: 'no session' });
    expect(accountProblemOf(row)).toBe('signed_out');
    expect(accountCanSignIn(row)).toBe(true);
  });

  it('believes a probe that found the account working', () => {
    // A stale `detail` from an old failure must not outvote a fresh success —
    // a row that kept an obsolete reason is how Sign in became permanent.
    const row = account({ ready: false, detail: 'some old failure', verdict: 'ok' });
    expect(accountProblemOf(row)).toBe('ok');
    expect(accountNeedsPerson(row)).toBe(false);
  });

  it('reads a signed_in verdict as fine, never as a problem of its own', () => {
    // nova on 2026-09-28: ChatGPT's Check now recorded `signed_in`, the row
    // passed it through as its problem, and Settings → Gateway crashed on it.
    const row = account({ id: 'ttbgjaeo-profile-15', verdict: 'signed_in', verdict_at: 1790587213.678499 });
    expect(accountProblemOf(row)).toBe('ok');
    expect(accountNeedsPerson(row)).toBe(false);
  });

  it('ignores verdicts that say nothing about the account', () => {
    // `busy` describes the moment; `unverified` means the provider has no probe.
    // Both fall through to whatever is otherwise known.
    expect(accountProblemOf(account({ ready: true, verdict: 'busy' }))).toBe('ok');
    expect(accountProblemOf(account({ ready: false, detail: 'has no Flow project', verdict: 'unverified' }))).toBe(
      'no_project',
    );
  });
});

describe('profiles a ChatGPT or Qwen login can reuse', () => {
  const account = (id: string, email: string | null = null): GatewayAccount => ({
    id, email, label: null, ready: true, started: true, signed_out: false, cooling: false, suspended: false, detail: null,
  });
  // nova on 2026-09-28: a Google profile ChatGPT had not loaded, one it had,
  // an empty profile, and the consent scratch profile.
  const roster = {
    providers: {
      flow: { label: 'Flow', loaded: true, runtime: true, accounts: [account('utsj5yh1-profile-2', 'a@x'), account('hnjqmo7s-profile-1', 'b@x')] },
      gemini: { label: 'Gemini', loaded: true, runtime: false, accounts: [account('utsj5yh1-profile-2', 'a@x')] },
      chatgpt: { label: 'ChatGPT', loaded: true, runtime: true, accounts: [account('hnjqmo7s-profile-1')] },
      qwen: { label: 'Qwen', loaded: true, runtime: true, accounts: [] },
    },
    imported: [
      { id: 'hnjqmo7s-profile-1', providers: ['flow', 'gemini', 'chatgpt'], pending: [], email: 'b@x' },
      { id: 'oauth-signin', providers: [], pending: [] },
      { id: 'profile-3', providers: [], pending: [] },
      { id: 'utsj5yh1-profile-2', providers: ['flow', 'gemini'], pending: [], email: 'a@x', label: 'Main' },
    ],
    source_root: '/data/firefox-source',
    restart_required: false,
    session: null,
  } satisfies GatewayRoster;

  it('offers Google profiles first and shows, but does not offer, one that already has it', () => {
    const choices = profilesForProvider(roster, 'chatgpt');
    expect(choices.map((c) => `${c.id}:${c.google ? 'g' : '-'}${c.has ? 'has' : ''}`)).toEqual([
      'utsj5yh1-profile-2:g',
      'profile-3:-',
      'hnjqmo7s-profile-1:ghas',
    ]);
    expect(choices[0]).toMatchObject({ email: 'a@x', label: 'Main' });
  });

  it('never offers the consent scratch profile', () => {
    expect(profilesForProvider(roster, 'qwen').some((c) => c.id === 'oauth-signin')).toBe(false);
    expect(profilesForProvider(roster, 'qwen').every((c) => !c.has)).toBe(true);
  });

  it('is empty before the roster has answered', () => {
    expect(profilesForProvider(undefined, 'chatgpt')).toEqual([]);
  });
});
