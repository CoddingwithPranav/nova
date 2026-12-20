'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type RFB from '@novnc/novnc';
import { API_URL } from '@/lib/api';

/**
 * The phone's view of a gateway sign-in browser (docs/mobile.md): noVNC on the
 * bridge, authorised by a one-time ticket the app minted — a WebView's socket
 * cannot carry the login header. Nothing else here: the app draws the
 * buttons, sends text to type through `postMessage`, and hears back
 * `connected` / `disconnected`.
 */
export default function RemoteViewerPage() {
  return (
    <Suspense fallback={null}>
      <Viewer />
    </Suspense>
  );
}

type Native = { postMessage(message: string): void };

function tell(message: Record<string, unknown>): void {
  (window as unknown as { ReactNativeWebView?: Native }).ReactNativeWebView?.postMessage(JSON.stringify(message));
}

function Viewer() {
  const params = useSearchParams();
  const canvas = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | null>(null);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const credentialId = params.get('cred') ?? '';
  const sessionId = params.get('session') ?? '';
  const ticket = params.get('ticket') ?? '';

  useEffect(() => {
    const target = canvas.current;
    if (!target || !credentialId || !sessionId || !ticket) return;
    let disposed = false;
    const base = API_URL.startsWith('/') ? `${window.location.origin}${API_URL}` : API_URL;
    const url = `${base.replace(/^http/, 'ws')}/gateway/${credentialId}/sessions/${sessionId}/vnc?ticket=${encodeURIComponent(ticket)}`;
    void import('@novnc/novnc').then(({ default: RFBClient }) => {
      if (disposed || !canvas.current) return;
      const client = new RFBClient(canvas.current, url, { wsProtocols: ['binary'] });
      client.scaleViewport = true;
      client.resizeSession = false;
      client.showDotCursor = true;
      client.background = '#000';
      client.addEventListener('connect', () => {
        setStatus('connected');
        tell({ type: 'connected' });
      });
      client.addEventListener('disconnect', () => {
        setStatus('disconnected');
        tell({ type: 'disconnected' });
      });
      rfb.current = client;
    });
    // Text from the app's box, typed as keystrokes into the focused field —
    // the way the dashboard's console does it (Google's fields ignore a paste).
    const onMessage = (event: MessageEvent) => {
      let message: { type?: string; text?: string } | null;
      try {
        message = JSON.parse(String(event.data)) as { type?: string; text?: string };
      } catch {
        return;
      }
      const client = rfb.current;
      if (!client || message?.type !== 'type' || typeof message.text !== 'string') return;
      for (const char of message.text) {
        const keysym = char === '\n' ? 0xff0d : char === '\t' ? 0xff09 : (char.codePointAt(0) ?? 0);
        if (keysym > 0 && keysym < 0x100) client.sendKey(keysym, null);
      }
    };
    window.addEventListener('message', onMessage);
    document.addEventListener('message', onMessage as EventListener);
    return () => {
      disposed = true;
      window.removeEventListener('message', onMessage);
      document.removeEventListener('message', onMessage as EventListener);
      rfb.current?.disconnect();
      rfb.current = null;
    };
  }, [credentialId, sessionId, ticket]);

  return (
    <div className="fixed inset-0 bg-black">
      <div ref={canvas} className="h-full w-full" onClick={() => rfb.current?.focus()} />
      {status !== 'connected' ? (
        <p className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-white/70">
          {!ticket ? 'This link has no ticket.' : status === 'connecting' ? 'Connecting to the sign-in browser…' : 'Disconnected — go back and open it again.'}
        </p>
      ) : null}
    </div>
  );
}
