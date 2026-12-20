import { randomUUID } from 'node:crypto';
import {
  authorizeAntigravity,
  exchangeAntigravity,
  type AntigravityAuthorization,
  type AntigravityTokenExchangeResult,
} from '@cortexkit/antigravity-auth-core';
import { accountFromExchange, type AccountStore, type AntigravityAccount } from './accounts.js';

/**
 * The Google consent flow, as a registry of in-flight logins.
 *
 * **Two things the standalone server did are deliberately not here.**
 *
 * It opened a browser itself, through the `open` package. That is wrong for a
 * lab: on the deployment there is no browser to open, and locally the
 * dashboard already opens the popup — before it makes the request, so the
 * popup blocker sees a click. The authorization URL is returned and the
 * browser is the caller's business.
 *
 * It also owned the `127.0.0.1:51121` callback listener. That is a process
 * concern, not a protocol one, and it is optional — so it lives in the API
 * module, which calls `completeFromCallbackUrl` exactly as the paste-the-URL
 * path does. Both routes match a login by its `state`, which is what makes
 * them one code path rather than two that can drift.
 */

const LOGIN_TTL_MS = 10 * 60 * 1000;

export type LoginStatus =
  | { status: 'pending'; authorizationUrl: string; expiresAt: number }
  | { status: 'success'; account: AntigravityAccount }
  | { status: 'failed'; error: string };

interface PendingLogin {
  authorization: AntigravityAuthorization;
  expectedState: string;
  expiresAt: number;
  status: LoginStatus;
}

export interface OAuthDependencies {
  authorize(projectId?: string): Promise<AntigravityAuthorization>;
  exchange(code: string, state: string): Promise<AntigravityTokenExchangeResult>;
  now(): number;
}

export const defaultOAuthDependencies: OAuthDependencies = {
  authorize: authorizeAntigravity,
  exchange: exchangeAntigravity,
  now: Date.now,
};

/** Google's OAuth client fixes this; it is not configurable. */
export const ANTIGRAVITY_CALLBACK_PORT = 51121;
export const ANTIGRAVITY_CALLBACK_PATH = '/oauth-callback';

function authState(url: string): string {
  const state = new URL(url).searchParams.get('state');
  if (!state) throw new Error('Authorization URL did not contain OAuth state');
  return state;
}

export function callbackValues(value: string): { code: string; state: string } {
  const url = new URL(value);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) throw new Error('Callback URL must contain code and state');
  return { code, state };
}

export class AntigravityOAuth {
  private readonly logins = new Map<string, PendingLogin>();

  constructor(
    private readonly accounts: AccountStore,
    private readonly dependencies: OAuthDependencies = defaultOAuthDependencies,
  ) {}

  /** Begins a login and returns the URL a person must visit. */
  async startLogin(
    projectId = '',
  ): Promise<{ id: string; authorizationUrl: string; expiresAt: number }> {
    this.prune();
    const authorization = await this.dependencies.authorize(projectId);
    const expectedState = authState(authorization.url);
    const id = randomUUID();
    const expiresAt = this.dependencies.now() + LOGIN_TTL_MS;

    this.logins.set(id, {
      authorization,
      expectedState,
      expiresAt,
      status: { status: 'pending', authorizationUrl: authorization.url, expiresAt },
    });

    return { id, authorizationUrl: authorization.url, expiresAt };
  }

  /** What became of one login. Polled by the page while the popup is open. */
  status(id: string): LoginStatus | null {
    this.prune();
    return this.logins.get(id)?.status ?? null;
  }

  /**
   * Finishes a login from the URL Google redirected to.
   *
   * The single completion path, whether the redirect was caught by the local
   * listener or pasted by hand. Matching on `state` rather than on a login id
   * is what allows that: the redirect carries no id of ours.
   */
  async completeFromCallbackUrl(callbackUrl: string): Promise<LoginStatus> {
    const values = callbackValues(callbackUrl);
    const entry = [...this.logins.values()].find((login) => login.expectedState === values.state);
    if (!entry) throw new Error('OAuth state is unknown or expired');
    return this.complete(entry, values.code, values.state);
  }

  /**
   * Drops one login that can no longer be completed.
   *
   * For a caller that started a login and then failed to put a browser in
   * front of it: leaving it pending would have the page poll a login nothing
   * can ever answer, until its TTL.
   */
  forget(id: string): void {
    this.logins.delete(id);
  }

  /** Forgets every in-flight login. Called when the module shuts down. */
  clear(): void {
    this.logins.clear();
  }

  private async complete(entry: PendingLogin, code: string, state: string): Promise<LoginStatus> {
    if (entry.status.status !== 'pending') throw new Error('OAuth login was already completed');
    if (entry.expiresAt <= this.dependencies.now()) throw new Error('OAuth login expired');
    if (state !== entry.expectedState) throw new Error('OAuth state mismatch');

    const result = await this.dependencies.exchange(code, state);
    if (result.type === 'failed') {
      entry.status = { status: 'failed', error: result.error };
      return entry.status;
    }

    const account = await this.accounts.upsert(accountFromExchange(result));
    entry.status = { status: 'success', account };
    return entry.status;
  }

  /**
   * Expires what has aged out.
   *
   * A pending login past its deadline becomes `failed` so the page stops
   * waiting and says why; the entry itself is kept for another TTL so a poll
   * arriving late reads "expired" rather than "no such login".
   */
  private prune(): void {
    const now = this.dependencies.now();
    for (const [id, login] of this.logins) {
      if (login.expiresAt <= now && login.status.status === 'pending') {
        login.status = { status: 'failed', error: 'OAuth login expired' };
      }
      if (login.expiresAt + LOGIN_TTL_MS <= now) this.logins.delete(id);
    }
  }
}
