import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { authorizeUrl, exchangeCode, OAuthGrantError } from '@homelab/credentials';
import {
  credentialTypeSpec,
  isOAuthCredentialType,
  isPendingOAuthConnection,
  OAUTH_PENDING_SUFFIX as PENDING_SUFFIX,
  type CredentialDto,
} from '@homelab/shared';
import { GuardedHttpClient, loadSsrfPolicy } from '@homelab/http-client';
import { QueueService } from '../queue/queue.service.js';
import { CredentialsService } from './credentials.service.js';
import { CONFIG, type AppConfig } from '../config.js';
import { fetchAccountIdentity, IdentityError } from './account-identity.js';

/**
 * The authorization-code flow, for credential types that cannot be a pasted key.
 *
 * Two routes and a nonce. The operator saves a client id and secret like any
 * other credential, presses Connect, consents at the provider, and comes back
 * to a credential whose tokens they never see and never have to renew.
 */
@Injectable()
export class OAuthService {
  private readonly logger = new Logger(OAuthService.name);
  private readonly http = new GuardedHttpClient({ policy: loadSsrfPolicy() });

  constructor(
    private readonly credentials: CredentialsService,
    private readonly queue: QueueService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * The callback URL the operator must register with the provider.
   *
   * Built from `API_PUBLIC_URL` — where this API answers as the outside world
   * reaches it — and **not** from `BETTER_AUTH_URL`, which is a different
   * thing that happens to look the same on a laptop.
   *
   * Better Auth composes its router path from `BETTER_AUTH_URL`'s path plus
   * its own `basePath`, so a deployment sets it to the bare origin or every
   * auth route 404s. The API itself is mounted behind `/api`. Deriving the
   * callback from the origin therefore produced
   * `https://host/credentials/oauth/callback`, which is a 404 — while the
   * route is at `https://host/api/credentials/oauth/callback`. Google was
   * redirected to a page that does not exist, the grant never completed, and
   * the whole thing read as a credential that would not connect.
   *
   * A redirect URI that disagrees with where the API actually answers fails at
   * the provider with an error naming neither side, which is why
   * `deploy.sh doctor` now fetches this value and proves it resolves.
   */
  redirectUri(): string {
    const base = this.config.API_PUBLIC_URL ?? this.config.BETTER_AUTH_URL;
    // A path on the base must survive: `https://host/api` + `credentials/...`
    // is the whole point, and `new URL('/x', base)` would discard the `/api`.
    return new URL('credentials/oauth/callback', `${base.replace(/\/+$/, '')}/`).toString();
  }

  /**
   * Begins a connection, returning the URL to send the operator's browser to.
   *
   * The `state` nonce is stored in Redis with a short life and deleted when it
   * is redeemed, so it is genuinely single-use. It could have been a signed
   * value with no storage at all — the authorization code is one-time, so a
   * replayed state buys an attacker nothing — but single-use costs one `SET`
   * and removes the need to reason about that.
   */
  async start(id: string): Promise<{ authorizeUrl: string; redirectUri: string }> {
    const credential = await this.credentials.get(id);
    const spec = this.specFor(credential);

    const values = await this.credentials.resolve(id, undefined, { renew: false });
    const clientId = values['clientId'];
    if (!clientId) {
      throw new BadRequestException(
        'Save the OAuth client id and secret on this credential before connecting.',
      );
    }

    const state = randomBytes(24).toString('base64url');
    await this.queue.redis.set(stateKey(state), id, 'PX', STATE_TTL_MS);

    // A Meta app built on "Facebook Login for Business" names its permissions
    // in a login configuration, and the dialog takes its id instead.
    const configId = values['configId']?.trim();

    return {
      authorizeUrl: authorizeUrl({
        spec,
        clientId,
        redirectUri: this.redirectUri(),
        state,
        ...(configId ? { params: { config_id: configId } } : {}),
      }),
      redirectUri: this.redirectUri(),
    };
  }

  /**
   * Starts connecting another account on the same provider app.
   *
   * Every account of a platform shares one app — one Google OAuth client, one
   * Meta app, one TikTok client key — so a second channel should not mean
   * pasting the same id and secret again. The secret cannot be sent to the
   * browser to be pasted back, so the copy happens here. The new credential is
   * named as pending and renamed after whoever consents (`complete`).
   */
  async startAnother(id: string): Promise<{ authorizeUrl: string; redirectUri: string; credentialId: string }> {
    const source = await this.credentials.get(id);
    this.specFor(source);
    const values = await this.credentials.resolve(id, undefined, { renew: false });
    const app = Object.fromEntries(
      APP_FIELDS.filter((name) => values[name]).map((name) => [name, values[name] as string]),
    );
    if (!app['clientId'] || !app['clientSecret']) {
      throw new BadRequestException('Save the app id and secret on this credential first.');
    }

    // A provider that refuses the redirect URI does so on its own page, so
    // the lab never hears back and the row stays pending. Pressing the button
    // again must not add "… 2 (connecting…)" beside it: one pending row per
    // provider, reused until it connects. It already carries the app fields.
    const rows = await this.credentials.list(source.type);
    const pending = rows.find(isPendingOAuthConnection);
    if (pending) return { ...(await this.start(pending.id)), credentialId: pending.id };

    const label = credentialTypeSpec(source.type)?.label ?? source.type;
    const existing = new Set(rows.map((row) => row.name));
    let name = `${label} ${PENDING_SUFFIX}`;
    for (let n = 2; existing.has(name); n += 1) name = `${label} ${n} ${PENDING_SUFFIX}`;

    const created = await this.credentials.create({ name, type: source.type, values: app });
    return { ...(await this.start(created.id)), credentialId: created.id };
  }

  /**
   * Completes a connection.
   *
   * Returns the credential rather than a redirect, so the controller decides
   * where a browser goes and this stays testable without one.
   */
  async complete(input: {
    code: string;
    state: string;
  }): Promise<{ credential: CredentialDto; warning?: string }> {
    // GETDEL: redeeming and deleting in one command, so two callbacks racing
    // on the same state cannot both succeed.
    const id = await this.queue.redis.getdel(stateKey(input.state));
    if (!id) {
      // Deliberately the same message for an unknown state, an expired one and
      // one already redeemed. Which of the three it was is not something the
      // holder of a bad state needs told.
      throw new BadRequestException(
        'This connection attempt is no longer valid. Press Connect and try again.',
      );
    }

    const credential = await this.credentials.get(id);
    const spec = this.specFor(credential);
    const values = await this.credentials.resolve(id, undefined, { renew: false });

    try {
      const tokens = await exchangeCode(this.http, {
        spec,
        clientId: values['clientId'] ?? '',
        clientSecret: values['clientSecret'] ?? '',
        redirectUri: this.redirectUri(),
        code: input.code,
      });

      // Only a refresh-token provider needs one. Instagram and Facebook keep
      // a grant alive differently (`tokenStyle`) and never issue one.
      if (spec.tokenStyle === 'refresh' && !tokens.refreshToken) {
        // Without one the grant dies in an hour, which on a schedule means it
        // dies overnight and looks like a provider outage. Better to refuse
        // now, while the person who can fix it is still looking at the screen.
        throw new BadRequestException(
          'The provider returned no refresh token, so this connection would stop working within the hour. ' +
            'Revoke this app in your provider account, then press Connect again.',
        );
      }

      // Whose account this is. Asked now, while the operator is watching, so a
      // personal Instagram account or a Facebook login with no Pages is
      // refused with the fix rather than discovered by a failed publish.
      let identity: Awaited<ReturnType<typeof fetchAccountIdentity>> = null;
      let warning: string | undefined;
      try {
        identity = await fetchAccountIdentity(credential.type, {
          ...values,
          accessToken: tokens.accessToken,
        });
      } catch (error) {
        if (error instanceof IdentityError && error.status === undefined) {
          throw new BadRequestException(error.message);
        }
        // A provider hiccup reading the profile is not a reason to throw away
        // a good grant; the Test button reads it again. But it is a reason to
        // say so where the operator is looking: the grant succeeded, the row
        // keeps its "(connecting…)" name, and the log was the only place that
        // explained why — "YouTube Data API v3 … is disabled", every time.
        warning = `Connected, but the account could not be read: ${(error as Error).message}`;
        this.logger.warn(`Connected ${id} but could not read the account: ${(error as Error).message}`);
      }

      let stored = await this.credentials.storeOAuthTokens(id, tokens, {
        ...(identity?.metadata ? { metadata: identity.metadata } : {}),
        ...(identity?.secrets ? { secrets: identity.secrets } : {}),
      });

      if (identity) {
        stored = await this.credentials.adoptAccountName(stored, identity.metadata);
      } else if (warning) {
        stored = await this.credentials.recordIdentityFailure(id, warning);
      }
      // The scope and the account, never the tokens.
      this.logger.log(
        `Connected credential ${id} (${identity?.summary ?? 'account unread'}) with scope: ${tokens.scope ?? 'unstated'}`,
      );
      return warning ? { credential: stored, warning } : { credential: stored };
    } catch (error) {
      if (error instanceof OAuthGrantError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private specFor(credential: CredentialDto) {
    if (!isOAuthCredentialType(credential.type)) {
      throw new BadRequestException(
        `"${credential.type}" credentials are configured with fields, not a connection.`,
      );
    }
    const spec = credentialTypeSpec(credential.type)?.oauth;
    if (!spec) throw new NotFoundException(`No OAuth settings for "${credential.type}"`);
    return spec;
  }
}

/** The fields that identify a provider app, copied by "Connect another account". */
const APP_FIELDS = ['clientId', 'clientSecret', 'configId'] as const;

/** Ten minutes: long enough to read a consent screen, short enough to expire. */
const STATE_TTL_MS = 10 * 60_000;

function stateKey(state: string): string {
  // Hashed, so a Redis key dump does not hand out live state values.
  return `homelab:oauth:state:${createHash('sha256').update(state).digest('hex')}`;
}
