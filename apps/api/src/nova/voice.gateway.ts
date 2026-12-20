import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Logger } from '@nestjs/common';
import { fromNodeHeaders } from 'better-auth/node';
import { WebSocket, WebSocketServer } from 'ws';
import { VOICE_PING_INTERVAL_MS, type VoiceOut } from '@homelab/shared';
import { resolveApiKeyUser } from '../auth/api-key-auth.js';
import type { Auth } from '../auth/auth.provider.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { LabSettingsService } from '../settings/lab-settings.service.js';
import type { NovaService } from './nova.service.js';
import { VoiceSession } from './voice-session.js';

const PATH = '/nova/voice';

export interface VoiceSocketDeps {
  auth: Auth;
  prisma: PrismaService;
  nova: NovaService;
  labSettings: LabSettingsService;
}

/**
 * The voice socket.
 *
 * Nest's HTTP adapter never sees an upgrade, so this hangs off the raw server
 * exactly as the gateway's VNC bridge does. Every frame is a JSON text frame —
 * the phone speaks and hears for itself, so no audio crosses it (ADR 0040).
 * `VoiceSession` holds every decision and this file holds none, which is what
 * keeps the turn loop testable without a socket.
 *
 * Authentication is the phone's bearer session, or an API key — the same
 * header the HTTP guard takes, through the same code.
 */
export function installVoiceSocket(server: Server, deps: VoiceSocketDeps): void {
  const log = new Logger('VoiceSocket');
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== PATH) return; // not ours — the VNC bridge reads its own

    const refuse = (status: number, reason: string) => {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };

    try {
      // Refused on the upgrade rather than accepted and then closed: a client
      // that connects and is dropped a moment later looks like a flaky network
      // and gets retried for ever, where a 401 is read and reported.
      const byKey = await resolveApiKeyUser(deps.prisma, request.headers.authorization);
      if (!byKey) {
        const session = await deps.auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
        if (!session?.user) return refuse(401, 'Unauthorized');
      }

      wss.handleUpgrade(request, socket, head, (client) => {
        attach(client, deps, log);
      });
    } catch (error) {
      log.warn(`Voice upgrade failed: ${(error as Error).message}`);
      refuse(500, 'Voice socket error');
    }
  });
}

function attach(client: WebSocket, deps: VoiceSocketDeps, log: Logger): void {
  const send = (frame: VoiceOut) => {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(frame));
  };

  log.log('Voice socket open');
  const session = new VoiceSession({
    run: (conversationId, content, position) =>
      deps.nova.send(conversationId, { content, spoken: true, ...(position ? { position } : {}) }),
    answer: (conversationId, callId, approved) => {
      deps.nova.answer(conversationId, callId, approved);
    },
    choose: (conversationId, callId, toolId) => {
      deps.nova.choose(conversationId, callId, toolId);
    },
    answerFields: (conversationId, callId, values) => {
      deps.nova.answerFields(conversationId, callId, values);
    },
    stop: (conversationId) => {
      deps.nova.stop(conversationId);
    },
    subscribe: (conversationId, listener) => deps.nova.subscribe(conversationId, listener),
    answerSave: (conversationId, callId, save) => {
      deps.nova.answerSave(conversationId, callId, save);
    },
    settings: async () => (await deps.labSettings.get()).voice,
    send,
    close: (reason) => client.close(1000, reason),
  });

  // Cloudflare closes a tunnel idle for 100 s, and a voice socket is idle by
  // design between utterances. `ws`'s own ping is a control frame the tunnel
  // counts as traffic.
  const heartbeat = setInterval(() => {
    if (client.readyState === WebSocket.OPEN) client.ping();
  }, VOICE_PING_INTERVAL_MS);
  heartbeat.unref?.();

  client.on('message', (data, isBinary) => {
    // No audio is accepted: a binary frame is a client from before ADR 0040.
    if (isBinary) return;
    void session.handleFrame(data.toString()).catch((error: Error) => {
      log.warn(`Voice frame failed: ${error.message}`);
      send({ type: 'error', message: error.message, code: null });
    });
  });

  const finish = () => {
    clearInterval(heartbeat);
    session.dispose();
  };

  client.on('close', (code, reason) => {
    log.log(`Voice socket closed (${code}${reason.length ? ` ${reason.toString()}` : ''})`);
    finish();
  });
  client.on('error', (error) => {
    log.warn(`Voice socket error: ${error.message}`);
    finish();
  });
}
