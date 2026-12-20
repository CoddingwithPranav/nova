import { createServer, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  errorCodeOf,
  HttpBlockedError,
  HttpNetworkError,
  HttpResponseTooLargeError,
  HttpTooManyRedirectsError,
  isRetryable,
} from '@homelab/tool-sdk';
import { DEFAULT_POLICY } from './ssrf.js';
import { GuardedHttpClient, loadSsrfPolicy, preferIPv4 } from './client.js';

/**
 * A real HTTP server on loopback.
 *
 * Which means these tests need the guard relaxed — the server is at 127.0.0.1,
 * which the policy exists to block. `allowPrivateNetworks` is therefore on for
 * behaviour tests, and off for the blocking tests below, which is the honest
 * way to test both halves.
 */
let server: Server;
let base: string;
let requests: Array<{ method: string; url: string; body: string }> = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      requests.push({
        method: request.method ?? 'GET',
        url: url.pathname,
        body: Buffer.concat(chunks).toString(),
      });

      if (url.pathname === '/json') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, method: request.method }));
        return;
      }
      if (url.pathname === '/binary') {
        response.writeHead(200, { 'content-type': 'image/png' });
        response.end(Buffer.alloc(2048, 7));
        return;
      }
      if (url.pathname === '/big') {
        response.writeHead(200, { 'content-type': 'application/octet-stream' });
        // Chunked, so no Content-Length: the cap has to be enforced while
        // reading rather than from the header.
        response.write(Buffer.alloc(64 * 1024));
        response.write(Buffer.alloc(64 * 1024));
        response.end();
        return;
      }
      if (url.pathname === '/declared-big') {
        response.writeHead(200, { 'content-length': '999999999' });
        response.end();
        return;
      }
      if (url.pathname.startsWith('/redirect/')) {
        const remaining = Number(url.pathname.split('/')[2] ?? 0);
        response.writeHead(302, {
          location: remaining <= 1 ? '/json' : `/redirect/${remaining - 1}`,
        });
        response.end();
        return;
      }
      if (url.pathname === '/redirect-303') {
        response.writeHead(303, { location: '/json' });
        response.end();
        return;
      }
      if (url.pathname === '/redirect-307') {
        response.writeHead(307, { location: '/json' });
        response.end();
        return;
      }
      if (url.pathname === '/redirect-to-metadata') {
        response.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        response.end();
        return;
      }
      if (url.pathname === '/redirect-to-file') {
        response.writeHead(302, { location: 'file:///etc/passwd' });
        response.end();
        return;
      }
      if (url.pathname === '/slow') {
        setTimeout(() => {
          response.writeHead(200);
          response.end('late');
        }, 3000);
        return;
      }
      if (url.pathname === '/status/500') {
        response.writeHead(500, { 'content-type': 'text/plain' });
        response.end('boom');
        return;
      }

      response.writeHead(404);
      response.end('not found');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Loopback is blocked by policy, so behaviour tests must opt in explicitly. */
function localClient(overrides = {}) {
  return new GuardedHttpClient({
    policy: { allowPrivateNetworks: true, allowedHosts: [] },
    ...overrides,
  });
}

describe('requests that should work', () => {
  it('performs a GET and reports status, headers, body and duration', async () => {
    const response = await localClient().request(`${base}/json`);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(JSON.parse(response.body!.toString())).toEqual({ ok: true, method: 'GET' });
    expect(response.durationMs).toBeGreaterThanOrEqual(0);
    expect(response.redirects).toEqual([]);
  });

  it('sends a method and a body', async () => {
    requests = [];
    await localClient().request(`${base}/json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });

    expect(requests[0]).toMatchObject({ method: 'POST', body: '{"hello":"world"}' });
  });

  it('returns a non-2xx as an ordinary answer, not an exception', async () => {
    // The tool decides what a 500 means. Throwing here would take that away
    // and make "check the status code" impossible.
    const response = await localClient().request(`${base}/status/500`);
    expect(response.status).toBe(500);
    expect(response.body!.toString()).toBe('boom');
  });

  it('streams a body without collecting it', async () => {
    const response = await localClient().request(`${base}/binary`, { stream: true });

    expect(response.body).toBeUndefined();
    expect(response.stream).toBeInstanceOf(Readable);

    let total = 0;
    for await (const chunk of response.stream!) total += (chunk as Buffer).length;
    expect(total).toBe(2048);
  });
});

describe('redirects', () => {
  it('follows them and records each hop', async () => {
    const response = await localClient().request(`${base}/redirect/2`);
    expect(response.status).toBe(200);
    expect(response.redirects).toHaveLength(2);
    expect(response.redirects[0]?.status).toBe(302);
  });

  it('refuses to follow more than the limit', async () => {
    await expect(
      localClient().request(`${base}/redirect/9`, { maxRedirects: 2 }),
    ).rejects.toThrow(HttpTooManyRedirectsError);
  });

  it('returns the 3xx itself when the limit is zero', async () => {
    // Not an error: the caller said not to follow, so the redirect is the
    // answer and Location is theirs to read.
    const response = await localClient().request(`${base}/redirect/1`, { maxRedirects: 0 });
    expect(response.status).toBe(302);
    expect(response.headers['location']).toBe('/json');
    expect(response.redirects).toHaveLength(0);
  });

  it('turns a 303 into a GET and drops the body', async () => {
    requests = [];
    await localClient().request(`${base}/redirect-303`, { method: 'POST', body: 'payload' });
    expect(requests.at(-1)).toMatchObject({ method: 'GET', body: '' });
  });

  it('keeps the method and body across a 307', async () => {
    // The entire reason 307 exists, and the thing a naive implementation
    // silently gets wrong.
    requests = [];
    await localClient().request(`${base}/redirect-307`, { method: 'POST', body: 'payload' });
    expect(requests.at(-1)).toMatchObject({ method: 'POST', body: 'payload' });
  });
});

describe('size limits', () => {
  it('refuses a body past the cap while reading it', async () => {
    // The response is chunked and declares no Content-Length, so this can only
    // be caught by counting during the read.
    await expect(
      localClient().request(`${base}/big`, { maxResponseBytes: 1024 }),
    ).rejects.toThrow(HttpResponseTooLargeError);
  });

  it('takes an honest Content-Length as an early exit', async () => {
    await expect(
      localClient().request(`${base}/declared-big`, { maxResponseBytes: 1024 }),
    ).rejects.toThrow(HttpResponseTooLargeError);
  });

  it('allows a body that fits', async () => {
    const response = await localClient().request(`${base}/binary`, { maxResponseBytes: 4096 });
    expect(response.body).toHaveLength(2048);
  });
});

describe('timeouts and cancellation', () => {
  it('gives up on a slow response', async () => {
    await expect(localClient().request(`${base}/slow`, { timeoutMs: 300 })).rejects.toThrow();
  });

  it('honours a caller signal, which is how job cancellation reaches a request', async () => {
    const controller = new AbortController();
    const pending = localClient().request(`${base}/slow`, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
  });
});

describe('the SSRF guard', () => {
  // No allowPrivateNetworks here: this is the real, shipped policy.
  const guarded = new GuardedHttpClient();

  it('refuses a literal loopback address', async () => {
    await expect(guarded.request(`${base}/json`)).rejects.toThrow(HttpBlockedError);
  });

  it('refuses the cloud metadata endpoint', async () => {
    await expect(
      guarded.request('http://169.254.169.254/latest/meta-data/', { timeoutMs: 2000 }),
    ).rejects.toThrow(HttpBlockedError);
  });

  it('refuses a non-http scheme before any connection is made', async () => {
    await expect(guarded.request('file:///etc/passwd')).rejects.toThrow(/scheme is not allowed/);
  });

  it('refuses credentials embedded in the URL', async () => {
    await expect(guarded.request('http://user:pass@example.com/')).rejects.toThrow(
      /credentials in the URL/,
    );
  });

  it('re-checks each redirect hop, not just the first URL', async () => {
    // The bypass this closes: a public URL that 302s to the metadata endpoint.
    // Checking only what the caller passed would let it through.
    const openToStart = new GuardedHttpClient({
      policy: { allowPrivateNetworks: false, allowedHosts: ['127.0.0.1'] },
    });
    await expect(
      openToStart.request(`${base}/redirect-to-metadata`, { timeoutMs: 3000 }),
    ).rejects.toThrow(HttpBlockedError);
  });

  it('refuses a redirect to a non-http scheme', async () => {
    const openToStart = new GuardedHttpClient({
      policy: { allowPrivateNetworks: false, allowedHosts: ['127.0.0.1'] },
    });
    await expect(openToStart.request(`${base}/redirect-to-file`)).rejects.toThrow(
      /scheme is not allowed/,
    );
  });

  it('lets an explicitly allowed host through without opening the whole range', async () => {
    const allowed = new GuardedHttpClient({
      policy: { allowPrivateNetworks: false, allowedHosts: ['127.0.0.1'] },
    });
    expect((await allowed.request(`${base}/json`)).status).toBe(200);
  });

  it('refuses a literal IP in the URL, which never reaches DNS', async () => {
    // Regression. The connect-time guard hooks the agent's DNS lookup, and a
    // URL like http://169.254.169.254/ never performs one — so the guard was
    // never consulted and the single most exploited SSRF target was reachable.
    // Literal addresses are now checked at the URL level instead.
    for (const url of [
      'http://127.0.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://[::1]/',
      'http://[fd00:ec2::254]/',
    ]) {
      await expect(guarded.request(url, { timeoutMs: 1000 })).rejects.toThrow(HttpBlockedError);
    }
  });

  it('still allows a public literal IP', async () => {
    // The fix must not block every numeric URL — only the reserved ranges.
    const checked = new GuardedHttpClient({ policy: { allowPrivateNetworks: false, allowedHosts: [] } });
    // Never connected: a bad port fails fast, and what matters is that it was
    // not refused by policy first.
    await expect(checked.request('http://93.184.216.34:1/', { timeoutMs: 500 })).rejects.not.toThrow(
      HttpBlockedError,
    );
  });

  it('names the address and the reason, so the operator can act', async () => {
    try {
      await guarded.request(`${base}/json`);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toMatch(/127\.0\.0\.1/);
      expect((error as Error).message).toMatch(/loopback/);
    }
  });
});

describe('loadSsrfPolicy', () => {
  it('locks everything down by default', () => {
    expect(loadSsrfPolicy({} as NodeJS.ProcessEnv)).toEqual({
      allowPrivateNetworks: false,
      allowedHosts: [],
    });
  });

  it('opens private networks only for the exact string "true"', () => {
    // The env-boolean trap: Boolean('false') is true, so anything looser here
    // would disable the guard for anyone who wrote HTTP_ALLOW_PRIVATE=false.
    expect(
      loadSsrfPolicy({ HTTP_ALLOW_PRIVATE_NETWORKS: 'false' } as NodeJS.ProcessEnv)
        .allowPrivateNetworks,
    ).toBe(false);
    expect(
      loadSsrfPolicy({ HTTP_ALLOW_PRIVATE_NETWORKS: '1' } as NodeJS.ProcessEnv)
        .allowPrivateNetworks,
    ).toBe(false);
    expect(
      loadSsrfPolicy({ HTTP_ALLOW_PRIVATE_NETWORKS: 'true' } as NodeJS.ProcessEnv)
        .allowPrivateNetworks,
    ).toBe(true);
  });

  it('parses a comma-separated allowlist', () => {
    expect(
      loadSsrfPolicy({ HTTP_ALLOWED_HOSTS: 'a.lan, *.b.lan ,' } as NodeJS.ProcessEnv).allowedHosts,
    ).toEqual(['a.lan', '*.b.lan']);
  });
});

describe('preferIPv4', () => {
  it('connects on IPv4 when a name answers IPv6 first', () => {
    // itunes.apple.com and trends.google.com both answer with v6 addresses;
    // the server this lab runs on has no v6 route, and a v6-first answer
    // would hang until the timeout and look like the site being down.
    const resolved = [
      { address: '2600:140f:b800:1af::2a1', family: 6 },
      { address: '23.208.176.31', family: 4 },
    ];
    expect(preferIPv4(resolved)).toEqual({ address: '23.208.176.31', family: 4 });
  });

  it('falls back to whatever was first when there is no IPv4', () => {
    expect(preferIPv4([{ address: '::1', family: 6 }])).toEqual({ address: '::1', family: 6 });
  });
});

describe('transport failures', () => {
  // Every one of these used to arrive as a plain "fetch failed" TypeError,
  // which the worker coded UNKNOWN and never retried on a non-idempotent
  // tool — the commonest failure there is, treated as the one nothing can be
  // decided about.
  const client = new GuardedHttpClient({ policy: { ...DEFAULT_POLICY, allowedHosts: ['127.0.0.1'] } });

  it('types a refused connection, and says nothing was sent', async () => {
    // A closed high port on loopback: the connect is refused before a byte
    // leaves this process. (Not port 1 — that is on fetch's blocked-port
    // list and fails as "bad port", which is a different thing entirely.)
    const failure = await client.request('http://127.0.0.1:45999/').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(HttpNetworkError);
    expect((failure as HttpNetworkError).sent).toBe(false);
    expect(isRetryable(failure, { idempotent: false })).toBe(true);
    expect(errorCodeOf(failure)).toBe('TRANSIENT');
  });

  it('leaves the caller’s own cancellation alone', async () => {
    const aborted = AbortSignal.abort();
    const failure = await client
      .request('http://127.0.0.1:45999/', { signal: aborted })
      .catch((error: unknown) => error);

    expect(failure).not.toBeInstanceOf(HttpNetworkError);
  });
});
