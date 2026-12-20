'use client';

import { useEffect, useState } from 'react';
import { signIn, signUp } from '@/lib/auth-client';
import { Welcome, setWelcomeSeen } from '@/components/welcome';
import { primeWelcomeAudio } from '@/components/welcome-sound';
import { GestureProvider } from '@/components/gestures/gesture-provider';
import { api } from '@/lib/api';

export default function SignInPage() {
  const [mode, setMode] = useState<'sign-in' | 'sign-up'>('sign-in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Signed in, and showing the welcome before going in. */
  const [welcoming, setWelcoming] = useState(false);
  /**
   * Whether this lab will accept a new account.
   *
   * `null` until the answer arrives. The sign-up toggle is hidden while it is
   * unknown and while it is false, because offering it on a closed lab ends in
   * "Email and password sign up is not enabled" — an error that reads like a
   * broken deployment when it is in fact the intended state. A production lab
   * closes sign-up after the operator account exists.
   */
  const [signupEnabled, setSignupEnabled] = useState<boolean | null>(null);
  /** On a public demo: the shared account, offered as a one-click sign-in. */
  const [demo, setDemo] = useState<{ email: string; password: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.auth
      .config()
      .then((config) => {
        if (cancelled) return;
        setSignupEnabled(config.signupEnabled);
        if (config.demo) {
          setDemo(config.demo);
          setEmail(config.demo.email);
          setPassword(config.demo.password);
        }
      })
      // A lab too old to have the endpoint, or an API that is down: leave the
      // toggle hidden. Sign-in is the path that matters here.
      .catch(() => { if (!cancelled) setSignupEnabled(false); });
    return () => { cancelled = true; };
  }, []);

  // If sign-up closes while this page is open on the sign-up tab, go back.
  useEffect(() => {
    if (signupEnabled === false) setMode('sign-in');
  }, [signupEnabled]);

  async function submit(event: React.FormEvent, as?: { email: string; password: string }) {
    event.preventDefault();
    // Inside the click: the only moment every browser lets the tour's music start.
    primeWelcomeAudio();
    setBusy(true);
    setError(null);

    const result = as
      ? await signIn.email(as)
      : mode === 'sign-in'
        ? await signIn.email({ email, password })
        : await signUp.email({ email, password, name });

    if (result.error) {
      setBusy(false);
      setError(result.error.message ?? 'That did not work. Check your details and try again.');
      return;
    }

    // Every sign-in opens with the welcome tour (operator, 2026-10-31) — here,
    // on this page, so the click that signed in is the one that lets its
    // music play. The app behind it is told the tour has been seen.
    setWelcomeSeen(true);
    setWelcoming(true);
  }

  // A full navigation rather than a client-side push: the session hook is
  // already mounted with a null session, and pushing would race the cookie
  // being picked up, bouncing straight back to this page.
  const enter = () => window.location.assign('/');

  if (welcoming) {
    return (
      <GestureProvider>
        <Welcome onDone={enter} />
      </GestureProvider>
    );
  }

  return (
    <main className="flex min-h-dvh items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8">
          <h1 className="font-display text-[36px] font-bold leading-[42px] tracking-tight text-text">
            Home Lab
          </h1>
          <p className="mt-2 text-sm text-text-dim">
            {demo
              ? 'A public demo of Nova, a self-hosted AI agent and workflow platform.'
              : mode === 'sign-in'
                ? 'Sign in to reach the console.'
                : 'Create the operator account for this lab.'}
          </p>
        </div>

        {demo ? (
          <div className="panel mb-4 space-y-3 p-5">
            <p className="text-[13px] leading-5 text-text-dim">
              Anyone can use the shared demo account. The data is sample data and resets every
              night; publishing, email and account settings are switched off, and runs are rate
              limited.
            </p>
            <p className="font-mono text-[12px] text-text-faint">
              {demo.email} · {demo.password}
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={(event) => void submit(event, demo)}
              className="h-[50px] w-full rounded-full bg-signal px-4 text-[15px] font-semibold text-ink transition-[opacity,transform] hover:opacity-90 active:scale-[0.97] disabled:opacity-45"
            >
              {busy ? 'Opening…' : 'Try the demo'}
            </button>
          </div>
        ) : null}

        <form onSubmit={submit} className="panel space-y-4 p-5">
          {mode === 'sign-up' ? (
            <Input label="Name" value={name} onChange={setName} required autoComplete="name" />
          ) : null}

          <Input
            label="Email"
            type="email"
            value={email}
            onChange={setEmail}
            required
            autoComplete="email"
          />
          <Input
            label="Password"
            type="password"
            value={password}
            onChange={setPassword}
            required
            autoComplete={mode === 'sign-in' ? 'current-password' : 'new-password'}
          />

          {error ? (
            <p className="rounded-xl border border-state-failed/30 bg-state-failed/5 px-3 py-2 text-[13px] text-state-failed">
              {error}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={busy}
            className="h-[50px] w-full rounded-full bg-signal px-4 text-[15px] font-semibold text-ink shadow-[0_4px_14px_-4px_color-mix(in_oklab,var(--color-signal)_60%,transparent)] transition-[opacity,transform] hover:opacity-90 active:scale-[0.97] disabled:opacity-45"
          >
            {busy ? 'Working…' : mode === 'sign-in' ? 'Sign in' : 'Create account'}
          </button>
        </form>

        {demo ? null : signupEnabled ? (
          <button
            type="button"
            onClick={() => {
              setMode(mode === 'sign-in' ? 'sign-up' : 'sign-in');
              setError(null);
            }}
            className="mt-4 w-full text-center text-xs text-text-faint transition-colors hover:text-signal"
          >
            {mode === 'sign-in' ? 'Set up the first account' : 'Already have an account? Sign in'}
          </button>
        ) : (
          <p className="mt-4 text-center text-xs text-text-faint">
            Sign-up is closed on this lab.
          </p>
        )}
      </div>
    </main>
  );
}

function Input({
  label,
  value,
  onChange,
  type = 'text',
  required,
  autoComplete,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  required?: boolean;
  autoComplete?: string;
}) {
  return (
    <label className="block">
      <span className="eyebrow">{label}</span>
      <input
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required={required}
        autoComplete={autoComplete}
        className="mt-1.5 h-12 w-full rounded-xl border border-line-bright/50 bg-panel-raised/80 px-4 text-[15px] text-text focus:border-signal focus:outline-none"
      />
    </label>
  );
}
