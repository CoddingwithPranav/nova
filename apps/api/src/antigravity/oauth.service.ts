import { createServer, type Server } from 'node:http';
import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  ANTIGRAVITY_CALLBACK_PATH,
  ANTIGRAVITY_CALLBACK_PORT,
  AntigravityOAuth,
  type LoginStatus,
} from '@homelab/antigravity';
import { AntigravityAccountStore } from './account-store.js';
import { GatewayService } from '../gateway/gateway.service.js';
import type { GatewaySession } from '@homelab/shared';

/**
 * Connecting a Google account, by whichever route this machine allows.
 *
 * Google's OAuth client for Antigravity hard-codes its redirect to
 * `http://localhost:51121/oauth-callback`. That is not configurable and not
 * negotiable, and it decides the shape of this whole service: the redirect can
 * only be caught on the machine the browser is running on.
 *
 * So there are two routes and they share one completion path:
 *
 * - **Local.** The API opens a listener on `127.0.0.1:51121`, Google redirects
 *   into it, and the page polls the login id until it flips.
 * - **Remote.** On a deployed lab there is no browser and nothing to listen
 *   for, so the page shows the authorization URL and takes the redirected URL
 *   back by hand.
 *
 * Both call `completeFromCallbackUrl`, which matches a login by its `state`.
 * That is what keeps them one code path rather than two that drift — and it is
 * why the remote route works even though the URL a person pastes has a host
 * this lab has never heard of.
 *
 * `ANTIGRAVITY_LOCAL_CALLBACK` decides which. It defaults to off, because the
 * expensive mistake is a deployed lab binding a port it cannot use and
 * reporting that as readiness.
 *
 * Since 2026-09-20 there is a third, and on a deployed lab it is the one that
 * works: **the gateway's own browser**. The redirect can only be caught on
 * the machine the browser runs on — so run the browser on a machine this lab
 * owns. The gateway opens the consent page in its stock Firefox (Google
 * refuses Playwright's build with "this browser or app may not be secure")
 * and keeps whatever Google redirects to `localhost:51121` beside it; this
 * service polls for that URL and finishes through the same
 * `completeFromCallbackUrl` as the other two. Nothing about the exchange, the
 * credential or ADR 0032 changes — only who holds the browser.
 */
@Injectable()
export class AntigravityOAuthService implements OnModuleDestroy {
  private readonly logger = new Logger(AntigravityOAuthService.name);
  private readonly oauth: AntigravityOAuth;
  private callbackServer: Server | null = null;

  /** Gateway-hosted logins still waiting on a redirect, by login id. */
  private readonly watched = new Map<string, { credentialId: string; sessionId: string; until: number }>();

  constructor(
    private readonly accounts: AntigravityAccountStore,
    private readonly gateway: GatewayService,
  ) {
    this.oauth = new AntigravityOAuth(accounts);
  }

  private get localCallbackEnabled(): boolean {
    return (process.env['ANTIGRAVITY_LOCAL_CALLBACK'] ?? 'false').toLowerCase() === 'true';
  }

  private get callbackPort(): number {
    const configured = Number(process.env['ANTIGRAVITY_CALLBACK_PORT']);
    return Number.isInteger(configured) && configured > 0
      ? configured
      : ANTIGRAVITY_CALLBACK_PORT;
  }

  /**
   * Starts a login.
   *
   * Reports whether the redirect will be caught for the caller, because that
   * is the difference between "wait" and "come back with the URL" and the page
   * cannot know it otherwise.
   */
  async start(): Promise<{
    id: string;
    authorizationUrl: string;
    expiresAt: number;
    localCallback: boolean;
  }> {
    if (this.localCallbackEnabled) await this.ensureCallbackServer();
    const login = await this.oauth.startLogin();
    return { ...login, localCallback: this.callbackServer !== null };
  }

  /**
   * Starts a login whose consent page opens in the gateway's own browser.
   *
   * The lab keeps its own PKCE verifier and `state`, so the gateway is only
   * lending a browser and a listener: it never exchanges the code, and the
   * account lands where every other Antigravity account does.
   */
  async startOnGateway(
    credentialId: string,
    profile: string | undefined,
  ): Promise<{ id: string; authorizationUrl: string; expiresAt: number; session: GatewaySession }> {
    const login = await this.oauth.startLogin();
    try {
      const session = await this.gateway.openOAuthSession(credentialId, {
        url: login.authorizationUrl,
        ...(profile ? { account: profile } : {}),
      });
      this.watched.set(login.id, { credentialId, sessionId: session.id, until: login.expiresAt });
      if (session.capture_bound === false) {
        this.logger.warn(
          'The gateway could not bind the OAuth callback port, so the redirect will not be caught. ' +
            'The sign-in still works; the URL has to be pasted back.',
        );
      }
      return { ...login, session };
    } catch (cause) {
      // The login would otherwise sit pending until its TTL with no browser
      // anywhere, and the operator would be told to poll something dead.
      this.oauth.forget(login.id);
      throw cause;
    }
  }

  /**
   * The login, and — for a gateway-hosted one still pending — a look at
   * whether Google has redirected yet.
   *
   * Polled rather than pushed because the capture lives in another process
   * and a webhook from the gateway would need a route, a secret and a way in
   * from a container that has none of those.
   */
  async statusAsync(id: string): Promise<LoginStatus | null> {
    const status = this.oauth.status(id);
    if (!status || status.status !== 'pending') {
      this.watched.delete(id);
      return status;
    }
    const watch = this.watched.get(id);
    if (!watch) return status;
    if (Date.now() > watch.until) {
      this.watched.delete(id);
      return status;
    }
    const session = await this.gateway.currentSession(watch.credentialId).catch(() => null);
    const captured = session?.id === watch.sessionId ? (session.captured_callback ?? null) : null;
    if (!captured) return status;

    this.watched.delete(id);
    const done = await this.complete(captured).catch((cause: unknown) => {
      this.logger.warn(`The captured Antigravity redirect could not be completed: ${String(cause)}`);
      return this.oauth.status(id);
    });
    // The browser has done its job; leaving it open holds the one display.
    await this.gateway.finishSession(watch.credentialId, watch.sessionId).catch(() => undefined);
    return done ?? status;
  }

  status(id: string): LoginStatus | null {
    return this.oauth.status(id);
  }

  /** The paste-the-URL route, and what the local listener calls. */
  async complete(callbackUrl: string): Promise<LoginStatus> {
    return this.oauth.completeFromCallbackUrl(callbackUrl);
  }

  async onModuleDestroy(): Promise<void> {
    this.oauth.clear();
    await this.closeCallbackServer();
  }

  /**
   * Binds the loopback listener, once.
   *
   * A bind failure is **not** fatal and does not fail the login: the port
   * being taken (a second lab, a leftover process, or the standalone server
   * still running) is a reason to fall back to the paste route, not a reason
   * nobody can connect an account. The login proceeds with
   * `localCallback: false` and the page asks for the URL.
   */
  private async ensureCallbackServer(): Promise<void> {
    if (this.callbackServer) return;

    const port = this.callbackPort;
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
      if (url.pathname !== ANTIGRAVITY_CALLBACK_PATH) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('Not found');
        return;
      }

      void this.complete(url.toString())
        .then((status) => {
          const ok = status.status === 'success';
          response.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' });
          response.end(page(ok ? 'Authentication complete' : 'Authentication failed'));
        })
        .catch((error: unknown) => {
          response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
          response.end(
            page('Authentication failed', error instanceof Error ? error.message : 'Unknown error'),
          );
        });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        // Loopback only. This accepts a Google redirect carrying an
        // authorization code, and there is no reason for anything off this
        // machine to be able to reach it.
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      this.callbackServer = server;
      this.logger.log(`Antigravity OAuth callback listening on 127.0.0.1:${port}`);
    } catch (error) {
      this.logger.warn(
        `Could not bind the Antigravity OAuth callback on 127.0.0.1:${port} (${
          error instanceof Error ? error.message : String(error)
        }). Sign-in will ask for the redirected URL instead.`,
      );
      server.close();
    }
  }

  private async closeCallbackServer(): Promise<void> {
    const server = this.callbackServer;
    if (!server) return;
    this.callbackServer = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** The tab Google lands on. Escaped, because the error text is the provider's. */
function page(heading: string, detail?: string): string {
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(heading)}</title><body style="font:16px system-ui;padding:3rem;max-width:34rem"><h1 style="font-size:1.4rem">${escapeHtml(heading)}</h1>${detail ? `<p style="color:#8a2f24">${escapeHtml(detail)}</p>` : ''}<p style="color:#667067">You can close this tab and return to the lab.</p>`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!,
  );
}
