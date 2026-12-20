import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpBlockedError } from '@homelab/tool-sdk';
import { createGuardedFetch } from './fetch.js';

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === '/hop') {
      response.writeHead(302, { location: '/json' });
      response.end();
      return;
    }
    if (request.url === '/to-metadata') {
      response.writeHead(307, { location: 'http://169.254.169.254/latest/meta-data' });
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, method: request.method }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('createGuardedFetch', () => {
  const open = createGuardedFetch({ policy: { allowPrivateNetworks: true, allowedHosts: [] } });

  it('is a working fetch where the policy allows the host', async () => {
    const response = await open(`${base}/json`, { method: 'POST', body: '{}' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, method: 'POST' });
  });

  it('follows a redirect by hand', async () => {
    const response = await open(`${base}/hop`);
    expect(await response.json()).toEqual({ ok: true, method: 'GET' });
  });

  it('refuses a literal private address under the default policy', async () => {
    const guarded = createGuardedFetch();
    await expect(guarded('http://169.254.169.254/latest/meta-data')).rejects.toBeInstanceOf(HttpBlockedError);
    await expect(guarded(`${base}/json`)).rejects.toBeInstanceOf(HttpBlockedError);
  });

  it('refuses a name that resolves to loopback, at connect time', async () => {
    const guarded = createGuardedFetch();
    await expect(guarded('http://localhost:8080/')).rejects.toThrow(/loopback|private|resolves/i);
  });

  it('lets an allowed host through, and still re-checks where it redirects', async () => {
    const allowed = createGuardedFetch({ policy: { allowPrivateNetworks: false, allowedHosts: ['127.0.0.1'] } });
    expect((await allowed(`${base}/json`)).status).toBe(200);
    await expect(allowed(`${base}/to-metadata`)).rejects.toBeInstanceOf(HttpBlockedError);
  });
});
