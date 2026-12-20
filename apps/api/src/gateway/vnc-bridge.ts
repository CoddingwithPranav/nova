import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Logger } from '@nestjs/common';
import { fromNodeHeaders } from 'better-auth/node';
import { WebSocket, WebSocketServer } from 'ws';
import type { Auth } from '../auth/auth.provider.js';
import type { GatewayService } from './gateway.service.js';
import { vncTickets } from './vnc-tickets.js';

const PATH = /^\/gateway\/([^/]+)\/sessions\/([^/]+)\/vnc$/;

/**
 * The one WebSocket the API carries: the dashboard's noVNC client to the
 * gateway's display session. Nest's HTTP adapter never sees an upgrade, so
 * this hangs off the raw server. The operator's Better Auth session is checked
 * on the upgrade exactly as the guard checks it on a request; only then is the
 * gateway dialled, with its API key and the session's own token — neither of
 * which the browser ever holds. Bytes are piped both ways and nothing is
 * interpreted: RFB is between noVNC and x11vnc.
 *
 * nginx's `/api/` block already forwards `Upgrade` with hour-long timeouts, so
 * the deployment needs no new location for this.
 */
export function installVncBridge(server: Server, auth: Auth, gateway: GatewayService): void {
  const log = new Logger('VncBridge');
  const wss = new WebSocketServer({
    noServer: true,
    // noVNC asks for `binary`; answering with it is what makes it proceed.
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });

  server.on('upgrade', async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const match = PATH.exec(url.pathname);
    if (!match) return; // not ours — Better Auth and Nest have no upgrades, so this is a stray

    const [, credentialId, sessionId] = match;
    const refuse = (status: number, reason: string) => {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };

    try {
      // A phone's WebView cannot send the bearer header on a socket, so it
      // brings a one-time ticket its app minted instead (vnc-tickets.ts).
      const ticket = url.searchParams.get('ticket');
      const allowed = ticket
        ? vncTickets.consume(ticket, credentialId!, sessionId!) !== null
        : Boolean((await auth.api.getSession({ headers: fromNodeHeaders(request.headers) }))?.user);
      if (!allowed) return refuse(401, 'Unauthorized');
      const target = await gateway.vncTarget(credentialId!, sessionId!);
      if (!target) return refuse(404, 'No such session');

      wss.handleUpgrade(request, socket, head, (client) => {
        const upstream = new WebSocket(target.url, ['binary'], { headers: { 'x-api-key': target.apiKey } });
        const closeBoth = () => {
          if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) client.close();
          if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close();
        };
        const pending: Buffer[] = [];
        client.on('message', (data) => {
          const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          if (upstream.readyState === WebSocket.OPEN) upstream.send(chunk);
          else pending.push(chunk);
        });
        upstream.on('open', () => {
          for (const chunk of pending.splice(0)) upstream.send(chunk);
        });
        upstream.on('message', (data) => {
          if (client.readyState === WebSocket.OPEN) client.send(data as Buffer);
        });
        upstream.on('unexpected-response', (_req, res) => {
          log.warn(`Gateway refused the VNC socket for ${sessionId}: ${res.statusCode}`);
          closeBoth();
        });
        client.on('close', closeBoth);
        upstream.on('close', closeBoth);
        client.on('error', closeBoth);
        upstream.on('error', (error) => {
          log.warn(`VNC upstream error for ${sessionId}: ${error.message}`);
          closeBoth();
        });
      });
    } catch (error) {
      log.warn(`VNC upgrade failed: ${(error as Error).message}`);
      refuse(500, 'Bridge error');
    }
  });
}
