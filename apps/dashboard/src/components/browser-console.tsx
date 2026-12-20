'use client';

import { useEffect, useRef, useState } from 'react';
import { useConfirm } from '@/components/ui/confirm';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ClipboardPaste, Clock, Loader2, LogOut, SkipForward } from 'lucide-react';
import type { GatewaySession, GatewaySessionVerdict } from '@homelab/shared';
import type RFB from '@novnc/novnc';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useToast } from '@/components/ui/toast';

/**
 * The server's browser, in this tab.
 *
 * A noVNC canvas over the API's bridge to the gateway's display session. What
 * the operator sees is the container's own Firefox on the exact profile that
 * needed a person — so a sign-in, a second factor or a Cloudflare challenge is
 * completed from the gateway's IP in the gateway's browser, which is the only
 * place the resulting session is valid. **Finish** closes that Firefox
 * cleanly (that is what flushes its cookies) and reports what the profile now
 * holds. Closing this dialog without Finish leaves the session to its timer.
 *
 * Two callers, one component: Settings → Gateway signs a provider profile in,
 * and the Antigravity page borrows the same browser for a Google OAuth
 * consent — the only place a redirect fixed at `localhost:51121` can be
 * caught on a deployed lab. It lives outside `settings/` for that reason.
 */
export function GatewayConsole({
  credentialId,
  session,
  onClose,
  onFinished,
  queue,
}: {
  credentialId: string;
  session: GatewaySession;
  onClose: () => void;
  onFinished: (verdict: GatewaySessionVerdict) => void;
  /**
   * Signing several accounts in one after another: **Next** saves this one
   * and opens the next, and is disabled on the last, where Finish ends the
   * queue (operator, 2026-10-18 — sixteen Google profiles one Sign in at a
   * time). Absent outside a queue.
   */
  queue?: {
    position: number;
    total: number;
    next: string | null;
    onNext: (verdict: GatewaySessionVerdict) => void;
    /** Leave this account for later and move on — or end the queue on the last one. */
    onSkip: (verdict: GatewaySessionVerdict) => void;
  };
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const canvas = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | null>(null);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const [expiresAt, setExpiresAt] = useState(session.expires_at * 1000);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, []);

  // The client library touches `window` at import time, so it is loaded here,
  // after mount, never during prerendering.
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    let disposed = false;
    void import('@novnc/novnc').then(({ default: RFBClient }) => {
      if (disposed || !canvas.current) return;
      const client = new RFBClient(canvas.current, api.gateway.vncUrl(credentialId, session.id), {
        wsProtocols: ['binary'],
      });
      client.scaleViewport = true;
      client.resizeSession = false;
      client.showDotCursor = true;
      client.background = 'transparent';
      client.addEventListener('connect', () => setStatus('connected'));
      client.addEventListener('disconnect', () => setStatus('disconnected'));
      rfb.current = client;
    });
    return () => {
      disposed = true;
      rfb.current?.disconnect();
      rfb.current = null;
    };
  }, [credentialId, session.id]);

  const extend = useMutation({
    mutationFn: () => api.gateway.extendSession(credentialId, session.id),
    onSuccess: (extended) => setExpiresAt(extended.expires_at * 1000),
    onError: (error: Error) => toast.error(error.message),
  });

  const confirm = useConfirm();
  const finish = useMutation({
    mutationFn: () => api.gateway.finishSession(credentialId, session.id),
    onSuccess: (verdict) => {
      void queryClient.invalidateQueries({ queryKey: ['gateway', credentialId] });
      onFinished(verdict);
    },
    onError: (error: Error) => {
      // The session may well be gone - the browser was closed by hand, the
      // reaper got there first, the request outlived a proxy. The operator
      // asked for it to end; leaving the modal up over an error is what made
      // Finish look broken.
      toast.error(error.message);
      void queryClient.invalidateQueries({ queryKey: ['gateway', credentialId] });
      onFinished({ ...session, finished: true, signed_in: null, providers: [], restart_required: false });
    },
  });

  // Next is Finish for this account, then the parent opens the next one.
  const next = useMutation({
    mutationFn: () => api.gateway.finishSession(credentialId, session.id),
    onSuccess: (verdict) => queue?.onNext(verdict),
    onError: (error: Error) => {
      toast.error(error.message);
      queue?.onNext({ ...session, finished: true, signed_in: null, providers: [], restart_required: false });
    },
  });
  // Skip still closes the browser — there is one display — but says nothing
  // about the login: the operator could not sign this one in right now.
  const skip = useMutation({
    mutationFn: () => api.gateway.finishSession(credentialId, session.id),
    onSuccess: (verdict) => queue?.onSkip(verdict),
    onError: () => queue?.onSkip({ ...session, finished: true, signed_in: null, providers: [], restart_required: false }),
  });
  const closing = finish.isPending || next.isPending || skip.isPending;

  const close = async () => {
    // Close used to leave the browser open for its whole timer, and the next
    // Sign in on any row answered "already open; finish it first".
    const end = await confirm({
      title: 'Finish this session?',
      body: 'Finish closes the remote browser and saves the login. Keep it open only if you mean to come back to it.',
      confirmLabel: 'Finish',
      cancelLabel: 'Keep open',
    });
    if (end) finish.mutate();
    else onClose();
  };

  /**
   * Types text into the remote browser as keystrokes.
   *
   * Not the VNC clipboard: that hands the text to x11vnc's X selection and
   * then needs a Ctrl+V the remote page may not honour (Google's sign-in
   * fields did not), and reading the local clipboard needs a permission the
   * browser often refuses. Keystrokes land in whatever field has focus, the
   * way a person's typing would.
   */
  const typeInto = (text: string) => {
    const client = rfb.current;
    if (!client) return toast.error('Not connected to the display.');
    for (const char of text) {
      const keysym = char === '\n' ? 0xff0d : char === '\t' ? 0xff09 : char.codePointAt(0) ?? 0;
      if (keysym > 0 && keysym < 0x100) client.sendKey(keysym, null);
    }
  };

  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return toast.info('Your clipboard is empty.');
      typeInto(text);
    } catch {
      toast.error('The browser refused clipboard access. Use the text box instead.');
    }
  };

  const [typed, setTyped] = useState('');
  const send = () => {
    if (!typed) return;
    typeInto(typed);
    setTyped('');
  };

  const secondsLeft = Math.max(0, Math.round((expiresAt - now) / 1000));
  const minutes = Math.floor(secondsLeft / 60);
  const seconds = String(secondsLeft % 60).padStart(2, '0');

  return (
    <Modal
      open
      // While it closes, nothing else may be pressed — a second Finish, a
      // Reopen or a new Sign in all race the browser that is shutting down.
      onClose={() => {
        if (!closing) void close();
      }}
      size="screen"
      title={`${queue ? `${queue.position} of ${queue.total} · ` : ''}${session.provider} · ${session.email ?? session.account}`}
      subtitle={
        session.target === 'source'
          ? 'Sign in here. This is the profile the gateway reads its cookies from.'
          : "This is the provider's own browser profile: clear the challenge it shows, then Finish."
      }
      footer={
        <div className="flex w-full items-center gap-2">
          <span className="flex items-center gap-1 font-code text-[11px] text-text-dim">
            <Clock className="size-3" />
            {minutes}:{seconds} left
          </span>
          <span className="font-code text-[11px] text-text-faint">
            {status === 'connected' ? 'connected' : status === 'connecting' ? 'connecting…' : 'disconnected'}
          </span>
          <span className="flex-1" />
          <input
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                send();
              }
            }}
            placeholder="Type here, Enter sends it to the focused field"
            className="w-64 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 font-code text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
            aria-label="Text to type into the remote browser"
          />
          <Button size="sm" onClick={send} disabled={!typed || closing}>
            Send
          </Button>
          <Button size="sm" icon={<ClipboardPaste className="size-3" />} onClick={() => void paste()} disabled={closing} title="Type your clipboard into the focused field">
            Paste
          </Button>
          <Button size="sm" onClick={() => extend.mutate()} disabled={extend.isPending || closing}>
            +15 min
          </Button>
          {queue ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => skip.mutate()}
              disabled={closing}
              title={queue.next ? `Leave this one for later and open ${queue.next}` : 'Leave this one for later and end the queue'}
            >
              {skip.isPending ? 'Skipping…' : 'Skip'}
            </Button>
          ) : null}
          {queue ? (
            <Button
              size="sm"
              variant="primary"
              icon={<SkipForward className="size-3" />}
              onClick={() => next.mutate()}
              disabled={closing || !queue.next}
              title={queue.next ? `Save this one and open ${queue.next}` : 'This is the last account — press Finish'}
            >
              {next.isPending ? 'Saving…' : 'Next'}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={queue?.next ? 'default' : 'primary'}
            icon={<LogOut className="size-3" />}
            onClick={() => finish.mutate()}
            disabled={closing}
          >
            {finish.isPending ? 'Closing…' : 'Finish'}
          </Button>
        </div>
      }
    >
      <div className="relative h-full p-2">
        {closing ? (
          <div role="alertdialog" aria-busy="true" aria-label="Closing the browser" className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-ink">
            <Loader2 className="size-6 animate-spin text-signal" />
            <p className="font-code text-xs text-text">
              {next.isPending
                ? `Saving the login, then opening ${queue?.next ?? 'the next account'}…`
                : skip.isPending
                  ? `Skipping — ${queue?.next ? `opening ${queue.next}…` : 'ending the queue…'}`
                  : 'Closing the browser and saving the login…'}
            </p>
            <p className="font-code text-[11px] text-text-faint">This closes by itself — it can take a few seconds.</p>
          </div>
        ) : null}
        <div
          ref={canvas}
          className="h-full w-full overflow-hidden rounded-2xl border border-line-bright/50 bg-ink"
          onClick={() => rfb.current?.focus()}
        />
        {status !== 'connected' ? (
          <p className="pointer-events-none absolute inset-0 flex items-center justify-center font-code text-xs text-text-dim">
            {status === 'connecting'
              ? "Connecting to the gateway's display…"
              : 'Disconnected from the display. Close this and press Reopen, or Finish to end the session.'}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
