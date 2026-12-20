import { request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import type express from 'express';
import { sandboxerBase, sandboxerToken } from './sandboxer.js';

/**
 * A coding agent's preview, served through the lab (docs/coding-agents.md).
 *
 * `/previews/<id>/<key>/…` → the sandboxer → the server the agent started
 * inside its sandbox. The page is whatever the agent wrote, so it is treated
 * as hostile to the lab:
 *
 * - **No session.** The key in the path is the whole credential (a capability
 *   URL, minted per sandbox and dying with it), so a preview works in any
 *   browser and is also its own share link. No lab cookie is needed or read.
 * - **No origin.** Every response carries `Content-Security-Policy: sandbox`,
 *   which gives the document an opaque origin even at the top level: script
 *   in it cannot read the lab's cookies, storage or API, although it is served
 *   from the lab's host. `Set-Cookie` from upstream is dropped for the same
 *   reason, and CORS is opened so the page can still call its own server from
 *   that opaque origin.
 *
 * Mounted on Express before the body parsers — a preview's POST is streamed
 * through untouched — and upgrades (a dev server's hot reload) ride the raw
 * server, as the VNC bridge's do.
 */

const PATH = /^\/(?:api\/)?previews\/([a-z0-9]{8,32})\/([a-f0-9]{32})(\/.*)?$/;
const KEY_TTL_MS = 30_000;
const keys = new Map<string, { key: string | null; at: number }>();

async function keyOf(id: string): Promise<string | null> {
  const cached = keys.get(id);
  if (cached && Date.now() - cached.at < KEY_TTL_MS) return cached.key;
  const base = sandboxerBase();
  if (!base) return null;
  const response = await fetch(`${base}/sandboxes/${id}`, { headers: { authorization: `Bearer ${sandboxerToken()}` } }).catch(() => null);
  const body = response?.ok ? ((await response.json()) as { previewKey?: unknown }) : null;
  const key = typeof body?.previewKey === 'string' ? body.previewKey : null;
  keys.set(id, { key, at: Date.now() });
  return key;
}

/** Equal-length comparison without early exit; the key is a secret. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

export const PREVIEW_HEADERS: Record<string, string> = {
  'content-security-policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock',
  'access-control-allow-origin': '*',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
  'cache-control': 'no-store',
};

async function authorise(pathname: string): Promise<{ id: string; rest: string } | null> {
  const match = PATH.exec(pathname);
  if (!match) return null;
  const [, id, key, rest] = match;
  const expected = await keyOf(id!);
  return expected && same(expected, key!) ? { id: id!, rest: rest ?? '' } : null;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://lab');
  const target = await authorise(url.pathname);
  if (!target) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('No such preview. It may have expired with its sandbox.\n');
    return;
  }
  // Without the trailing slash, every relative asset resolves one level up.
  if (target.rest === '') {
    res.writeHead(308, { location: `${url.pathname}/${url.search}` });
    res.end();
    return;
  }
  const base = new URL(sandboxerBase()!);
  const headers = { ...req.headers };
  delete headers['cookie'];
  delete headers['authorization'];
  const upstream = httpRequest(
    {
      host: base.hostname,
      port: base.port || 80,
      path: `/sandboxes/${target.id}/proxy${target.rest}${url.search}`,
      method: req.method,
      headers: { ...headers, host: base.host, authorization: `Bearer ${sandboxerToken()}` },
    },
    (answer) => {
      const out = { ...answer.headers };
      delete out['set-cookie'];
      res.writeHead(answer.statusCode ?? 502, { ...out, ...PREVIEW_HEADERS });
      answer.pipe(res);
    },
  );
  upstream.on('error', (error) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain', ...PREVIEW_HEADERS });
    res.end(`The preview is not answering: ${error.message}\n`);
  });
  req.pipe(upstream);
}

export function installPreviewProxy(app: express.Express, server: Server): void {
  app.use((req, res, next) => {
    if (!PATH.test(req.path)) return next();
    void handle(req, res).catch(next);
  });

  server.on('upgrade', async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(request.url ?? '/', 'http://lab');
    if (!PATH.test(url.pathname)) return; // not ours
    const target = await authorise(url.pathname).catch(() => null);
    const base = sandboxerBase();
    if (!target || !base) return socket.destroy();
    const upstreamBase = new URL(base);
    const upstream = connect(Number(upstreamBase.port || 80), upstreamBase.hostname, () => {
      const headers = Object.entries(request.headers)
        .filter(([key]) => !['host', 'cookie', 'authorization'].includes(key))
        .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
        .join('\r\n');
      upstream.write(
        `${request.method} /sandboxes/${target.id}/proxy${target.rest}${url.search} HTTP/1.1\r\nhost: ${upstreamBase.host}\r\nauthorization: Bearer ${sandboxerToken()}\r\n${headers}\r\n\r\n`,
      );
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
}
