'use client';

import { Suspense, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';

/**
 * Where an MCP server's sign-in lands (via the API's callback).
 *
 * Opened as a popup by the MCP panel: it tells the panel in the opener and
 * closes. Opened as the whole tab — a phone blocks popups, so the panel
 * navigated here instead — it goes back to Settings → MCP.
 */
export default function McpCallbackPage() {
  return (
    <Suspense fallback={null}>
      <Report />
    </Suspense>
  );
}

function Report() {
  const params = useSearchParams();
  const status = params.get('status') ?? 'error';
  const message = params.get('message');

  useEffect(() => {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage({ type: 'mcp-auth', status, message }, window.location.origin);
      window.close();
      return;
    }
    const back = new URL('/settings', window.location.origin);
    back.searchParams.set('tab', 'mcp');
    window.location.replace(back.toString());
  }, [status, message]);

  return (
    <p className="p-6 text-sm text-text-dim">
      {status === 'ready' ? 'Signed in. You can close this window.' : (message ?? 'The sign-in did not complete.')}
    </p>
  );
}
