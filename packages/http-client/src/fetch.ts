import { fetch as undiciFetch, type Dispatcher } from 'undici';
import { HttpBlockedError, HttpTooManyRedirectsError } from '@homelab/tool-sdk';
import { assertUrlAllowed, DEFAULT_MAX_REDIRECTS, guardedAgent } from './client.js';
import { DEFAULT_POLICY, type SsrfPolicy } from './ssrf.js';

/**
 * A WHATWG `fetch` behind the same SSRF guard as `GuardedHttpClient`.
 *
 * For a library that insists on a `fetch` of its own — the MCP client takes
 * one, and holds a server-sent-event stream open on it for as long as the
 * connection lives — where handing it the global would open a door around
 * the guard (docs/http-safety.md). The rules are the client's, not a copy:
 * the URL-level check (scheme, credentials, a literal private address) on
 * every hop, and the connect-time DNS check through the one guarded agent.
 *
 * What it deliberately does not do is impose a whole-exchange timeout or a
 * size cap: a long-lived event stream is the *point* of the caller, and it
 * passes its own `signal` for each request it wants bounded.
 */
export interface GuardedFetchOptions {
  policy?: SsrfPolicy;
  maxRedirects?: number;
  /** Injected by tests. */
  dispatcher?: Dispatcher;
}

export type GuardedFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function createGuardedFetch(options: GuardedFetchOptions = {}): GuardedFetch {
  const policy = options.policy ?? DEFAULT_POLICY;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const dispatcher = options.dispatcher ?? guardedAgent(policy);

  return async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let current = assertUrlAllowed(policy, raw);
    let method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let body = init.body;

    for (let hop = 0; ; hop += 1) {
      let response: Response;
      try {
        response = (await undiciFetch(current.toString(), {
          ...(init as object),
          method,
          body: body as never,
          // Followed by hand so every hop is re-checked, exactly as the client does.
          redirect: 'manual',
          dispatcher,
        })) as unknown as Response;
      } catch (error) {
        // undici reports every connect failure as "fetch failed", the guard's
        // refusal included. Surfaced as itself, so a caller can say it was the
        // SSRF policy rather than a server that is down.
        const cause = (error as { cause?: unknown }).cause;
        if (cause instanceof HttpBlockedError) throw cause;
        throw error;
      }

      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      if (!location) return response;
      if (hop >= maxRedirects) {
        void response.body?.cancel();
        throw new HttpTooManyRedirectsError(maxRedirects);
      }
      void response.body?.cancel();

      const next = assertUrlAllowed(policy, new URL(location, current).toString());
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== 'HEAD')) {
        method = 'GET';
        body = undefined;
      } else if (body instanceof ReadableStream) {
        throw new HttpBlockedError(
          'The server redirected a streamed request body, which cannot be replayed.',
          'unreplayable-redirect',
        );
      }
      current = next;
    }
  };
}
