'use client';

import { useEffect, useMemo, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { appStateFrom, withAppStorage } from '@homelab/shared';
import { appHtmlQuery } from './use-saved-apps';

/** Where a saved app's own storage lives in the dashboard's — keyed by the saved app, so a fix keeps the data. */
const stateKey = (savedAppId: string) => `nova.app.${savedAppId}`;

function readState(savedAppId: string): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(stateKey(savedAppId)) ?? '{}') as unknown;
    return appStateFrom({ type: 'nova-app-storage', state: parsed }) ?? {};
  } catch {
    return {};
  }
}

/**
 * A saved app, running. The same sandbox as `HtmlPreview` — `allow-scripts`
 * only, an opaque origin, never the lab's cookie — with `withAppStorage`
 * giving it a `localStorage` that survives: the app posts its state, this
 * keeps it, and the next open seeds it back.
 */
export function AppFrame({ savedAppId, artifactId, title, onReady }: { savedAppId: string; artifactId: string; title: string; onReady?: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const html = useQuery(appHtmlQuery(artifactId));

  // Built once per version of the app: re-seeding on every save would reload
  // the page under the person using it.
  const source = useMemo(() => (html.data ? withAppStorage(html.data, readState(savedAppId)) : null), [html.data, savedAppId]);

  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const state = appStateFrom(event.data);
      if (!state) return;
      try {
        localStorage.setItem(stateKey(savedAppId), JSON.stringify(state));
      } catch {
        /* storage full or blocked: the app keeps working, it just forgets */
      }
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [savedAppId]);

  if (html.error) return <p className="p-4 text-sm text-state-failed">{html.error.message}</p>;
  if (source === null) return <div className="h-full w-full animate-pulse bg-panel-raised" />;
  return (
    <iframe
      ref={frame}
      title={title}
      sandbox="allow-scripts allow-modals allow-downloads"
      referrerPolicy="no-referrer"
      srcDoc={source}
      onLoad={onReady}
      className="h-full w-full border-0 bg-white"
    />
  );
}
