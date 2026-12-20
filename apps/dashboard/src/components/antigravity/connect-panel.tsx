'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ExternalLink, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { GatewaySession } from '@homelab/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { BrandMark } from '@/components/brand/brand-mark';
import { GatewayConsole as BrowserConsole } from '@/components/browser-console';

type Phase =
  | { kind: 'idle' }
  | { kind: 'opening' }
  | {
      kind: 'waiting';
      id: string;
      authorizationUrl: string;
      localCallback: boolean;
      /** Set when the gateway is holding the browser; shown over noVNC. */
      session?: GatewaySession;
      credentialId?: string;
    }
  | { kind: 'success'; email: string | null }
  | { kind: 'failed'; error: string };

/**
 * Connecting a Google account, by whichever route this lab allows.
 *
 * The popup is opened **before** the request, on the click, so the browser
 * sees a user gesture and does not block it. Then the reply says whether the
 * redirect will be caught (`localCallback`): if so the page polls; if not — a
 * deployed lab with no local browser — it shows the URL and asks for the
 * redirected one back. Both end at the same server route.
 *
 * There is a third, and on a deployed lab it is the one that works: **sign in
 * on the server**. Google fixes the redirect at `localhost:51121`, so instead
 * of finding a browser that can reach it, the lab borrows one that already
 * can — the gateway's own Firefox, shown here over noVNC. Picking a profile
 * that is already signed in to Google makes it a single click; it is also
 * the *stock* Firefox, which is what stops Google answering "this browser or
 * app may not be secure".
 */
export function ConnectPanel({
  compact = false,
  onConnected,
}: {
  compact?: boolean;
  onConnected?: () => void;
}) {
  const client = useQueryClient();
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [pasted, setPasted] = useState('');
  const popupRef = useRef<Window | null>(null);

  const finish = async (email: string | null) => {
    await client.invalidateQueries({ queryKey: ['antigravity'] });
    setPhase({ kind: 'success', email });
    onConnected?.();
  };

  const start = useMutation({
    mutationFn: async () => {
      // Opened on the click, navigated once the URL is known.
      popupRef.current = window.open('', 'antigravity-google-login', 'popup,width=540,height=720');
      return api.antigravity.startLogin();
    },
    onMutate: () => setPhase({ kind: 'opening' }),
    onSuccess: (login) => {
      if (popupRef.current && !popupRef.current.closed) {
        popupRef.current.location.href = login.authorizationUrl;
      } else {
        window.open(login.authorizationUrl, '_blank', 'noopener,noreferrer');
      }
      setPhase({
        kind: 'waiting',
        id: login.id,
        authorizationUrl: login.authorizationUrl,
        // Absent means nobody here is listening — the paste route.
        localCallback: login.localCallback ?? false,
      });
    },
    onError: (error: Error) => {
      popupRef.current?.close();
      setPhase({ kind: 'failed', error: error.message });
    },
  });

  const profiles = useQuery({
    queryKey: ['antigravity', 'login-profiles'],
    queryFn: api.antigravity.loginProfiles,
    staleTime: 60_000,
  });

  /** Sign in inside the gateway's browser, shown here. */
  const gateway = useQuery({ queryKey: ['gateway', 'default'], queryFn: api.gateway.defaultCredential });

  const startOnServer = useMutation({
    mutationFn: (profile: string | undefined) =>
      api.antigravity.startLogin({ via: 'gateway', ...(profile ? { profile } : {}) }),
    onMutate: () => setPhase({ kind: 'opening' }),
    onSuccess: (login) => {
      setPhase({
        kind: 'waiting',
        id: login.id,
        authorizationUrl: login.authorizationUrl,
        // The gateway is catching the redirect, so this page polls either way.
        localCallback: true,
        ...(login.session ? { session: login.session } : {}),
        ...(gateway.data?.credentialId ? { credentialId: gateway.data.credentialId } : {}),
      });
    },
    onError: (error: Error) => setPhase({ kind: 'failed', error: error.message }),
  });

  const complete = useMutation({
    mutationFn: (callbackUrl: string) => api.antigravity.completeLogin(callbackUrl),
    onSuccess: async (status) => {
      if (status.status === 'success') await finish(status.account.email);
      else if (status.status === 'failed') setPhase({ kind: 'failed', error: status.error });
    },
    onError: (error: Error) => setPhase({ kind: 'failed', error: error.message }),
  });

  // Poll while a local callback is expected. 900 ms, the cadence the
  // standalone app used — fast enough that the flip feels immediate.
  useEffect(() => {
    if (phase.kind !== 'waiting' || !phase.localCallback) return;
    const id = phase.id;
    const timer = setInterval(async () => {
      try {
        const status = await api.antigravity.loginStatus(id);
        if (status.status === 'success') {
          clearInterval(timer);
          popupRef.current?.close();
          await finish(status.account.email);
        } else if (status.status === 'failed') {
          clearInterval(timer);
          popupRef.current?.close();
          setPhase({ kind: 'failed', error: status.error });
        }
      } catch {
        // A transient read failure is not a failed login.
      }
    }, 900);
    return () => clearInterval(timer);
  }, [phase.kind === 'waiting' ? phase.id : null]);

  return (
    <div className={compact ? '' : 'panel p-5'}>
      {!compact && (
        <div className="mb-4 flex items-start gap-3">
          <span className="rounded-lg border border-line-bright/50 bg-ink p-1.5">
            <BrandMark id="antigravity" className="size-5" />
          </span>
          <div>
            <p className="eyebrow">Google Antigravity</p>
            <h2 className="font-display text-lg text-text">Connect a Google account</h2>
            <p className="mt-1 text-xs text-text-dim">
              An unofficial client for a private Google API. Google may change it, block it, or
              restrict the account. Each account you connect becomes its own credential.
            </p>
          </div>
        </div>
      )}

      {phase.kind === 'idle' || phase.kind === 'failed' ? (
        <div className="space-y-3">
          {phase.kind === 'failed' && (
            <p className="flex items-start gap-2 rounded-lg border border-state-failed/30 bg-state-failed/5 px-3 py-2 text-xs text-state-failed">
              <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
              {phase.error}
            </p>
          )}
          <Button variant="primary" onClick={() => start.mutate()} disabled={start.isPending}>
            Sign in with Google
          </Button>

          {(profiles.data?.profiles.length ?? 0) > 0 && (
            <div className="rounded-2xl border border-line-bright/50 p-3">
              <p className="text-xs text-text">Or sign in on the server</p>
              <p className="mt-1 text-[11px] leading-relaxed text-text-dim">
                Opens the consent page in the lab&apos;s own browser and catches Google&apos;s
                redirect there — the only route that completes without pasting a URL back. Pick a
                profile that is already signed in and it is one click.
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {profiles.data!.profiles.map((profile) => (
                  <Button
                    key={profile.id}
                    size="sm"
                    disabled={startOnServer.isPending}
                    onClick={() => startOnServer.mutate(profile.id)}
                    title={profile.id}
                  >
                    {profile.email ?? profile.id}
                  </Button>
                ))}
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={startOnServer.isPending}
                  onClick={() => startOnServer.mutate(undefined)}
                  title="A fresh profile — Google will ask for the password"
                >
                  A different account…
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {phase.kind === 'opening' && (
        <p className="flex items-center gap-2 text-xs text-text-dim">
          <Loader2 className="size-3.5 animate-spin" /> Opening Google…
        </p>
      )}

      {phase.kind === 'waiting' && phase.localCallback && (
        <div className="space-y-2">
          <p className="flex items-center gap-2 text-xs text-text-dim">
            <Loader2 className="size-3.5 animate-spin text-signal" />
            {phase.session
              ? 'Waiting for Google. Finish signing in in the browser below.'
              : 'Waiting for Google. Finish signing in in the other window.'}
          </p>
          <Button variant="ghost" size="sm" onClick={() => setPhase({ kind: 'idle' })}>
            Cancel
          </Button>
        </div>
      )}

      {phase.kind === 'waiting' && !phase.localCallback && (
        <div className="space-y-3">
          <p className="text-xs text-text-dim">
            This lab cannot catch Google&apos;s redirect — it lands on{' '}
            <code className="font-code text-[11px]">localhost:51121</code>, which only a browser on
            the API&apos;s machine can reach. Sign in, then paste the address bar back here once it
            shows that URL (the page itself will not load — that is expected).
          </p>
          <a
            href={phase.authorizationUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1.5 text-xs text-signal hover:underline"
          >
            Open Google sign-in <ExternalLink className="size-3" />
          </a>
          <div className="flex gap-2">
            <input
              value={pasted}
              onChange={(event) => setPasted(event.target.value)}
              placeholder="http://localhost:51121/oauth-callback?code=…&state=…"
              className="flex-1 rounded-xl border border-line-bright/50 bg-ink px-2.5 py-1.5 text-[11px] text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
            />
            <Button
              variant="primary"
              size="sm"
              disabled={!pasted.trim() || complete.isPending}
              onClick={() => complete.mutate(pasted.trim())}
            >
              Connect
            </Button>
          </div>
        </div>
      )}

      {phase.kind === 'waiting' && phase.session && phase.credentialId && (
        <BrowserConsole
          credentialId={phase.credentialId}
          session={phase.session}
          onClose={() => setPhase({ kind: 'idle' })}
          onFinished={() => {
            // Closed before Google redirected — the service finishes the
            // session itself once it captures, so reaching here means the
            // consent never completed.
            setPhase({ kind: 'idle' });
          }}
        />
      )}

      {phase.kind === 'success' && (
        <div className="space-y-2">
          <p className="flex items-center gap-2 text-xs text-state-completed">
            <Check className="size-3.5" />
            Connected{phase.email ? ` ${phase.email}` : ''}.
          </p>
          <p className="flex items-center gap-1.5 text-[11px] text-text-faint">
            <ShieldCheck className="size-3" />
            Signed in is not the same as entitled — press Test on the credential to prove the
            account can generate.
          </p>
          <Button variant="ghost" size="sm" onClick={() => setPhase({ kind: 'idle' })}>
            Connect another
          </Button>
        </div>
      )}
    </div>
  );
}
