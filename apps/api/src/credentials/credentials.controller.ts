import { Controller, Delete, Get, Inject, Param, Patch, Post, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { createCredentialSchema, updateCredentialSchema } from '@homelab/shared';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CredentialsService } from './credentials.service.js';
import { OAuthService } from './oauth.service.js';
import { CONFIG, type AppConfig } from '../config.js';

const listQuerySchema = z.object({ type: z.string().optional() });

/**
 * What a provider sends back to the callback.
 *
 * Every field is optional because a refusal carries `error` and no `code`, and
 * a schema demanding `code` would turn "the operator clicked Cancel" into a
 * validation failure rather than a message.
 */
const callbackQuerySchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

/**
 * Never `@Public()`. The global AuthGuard covers every route here, and a
 * credential route that opted out would be a secret store with no door on it.
 */
@ApiTags('credentials')
@Controller('credentials')
export class CredentialsController {
  constructor(
    private readonly credentials: CredentialsService,
    private readonly oauth: OAuthService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Completes a connection, then sends the browser back to the settings page.
   *
   * Declared before `:id` so "oauth" is not read as a credential id — the same
   * ordering constraint "types" has. It answers a redirect from the provider,
   * so it is a browser navigation carrying the session cookie, and the global
   * AuthGuard applies to it exactly as to every other route here.
   */
  @Get('oauth/callback')
  async callback(
    @ZodQuery(callbackQuerySchema) query: z.infer<typeof callbackQuerySchema>,
    @Res() response: Response,
  ): Promise<void> {
    const settings = new URL('/settings', this.config.CORS_ORIGIN);
    settings.searchParams.set('tab', 'integrations');

    // The provider reports a refusal by redirecting here with `error`, not by
    // failing the request, so a declined consent screen must be read out of
    // the query rather than caught.
    if (query.error) {
      settings.searchParams.set('connectError', query.error_description ?? query.error);
      response.redirect(settings.toString());
      return;
    }

    try {
      const { credential, warning } = await this.oauth.complete({
        code: query.code!,
        state: query.state!,
      });
      settings.searchParams.set('connected', credential.id);
      if (warning) settings.searchParams.set('connectWarning', warning);
    } catch (error) {
      // Redirected rather than rethrown: this is a browser navigation, and a
      // JSON error body is a dead end for the person who was just clicking
      // through a consent screen.
      settings.searchParams.set(
        'connectError',
        error instanceof Error ? error.message : 'Could not complete the connection.',
      );
    }
    response.redirect(settings.toString());
  }

  /** The callback URL to register with the provider, shown beside the form. */
  @Get('oauth/redirect-uri')
  redirectUri() {
    return { redirectUri: this.oauth.redirectUri() };
  }

  /** Starts a connection. The client sends the browser to the URL returned. */
  @Post(':id/oauth/start')
  start(@Param('id') id: string) {
    return this.oauth.start(id);
  }

  /**
   * Connects a second account with the same app: copies this credential's app
   * id and secret — which never leave the server — into a new credential, and
   * starts its connection.
   */
  @Post(':id/oauth/another')
  another(@Param('id') id: string) {
    return this.oauth.startAnother(id);
  }

  /**
   * The provider catalogue: what can be configured, which fields each needs,
   * and how to obtain one. Declared before `:id` so "types" is not read as one.
   */
  @Get('types')
  types() {
    return this.credentials.catalogue();
  }

  @Get()
  list(@ZodQuery(listQuerySchema) query: z.infer<typeof listQuerySchema>) {
    return this.credentials.list(query.type);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.credentials.get(id);
  }

  @Get(':id/usages')
  usages(@Param('id') id: string) {
    return this.credentials.workflowsUsing(id).then((workflows) => ({ workflows }));
  }

  @Post()
  create(
    @ZodBody(createCredentialSchema) body: z.infer<typeof createCredentialSchema>,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.credentials.create(body, user?.id);
  }

  @Patch(':id')
  update(
    @Param('id') id: string,
    @ZodBody(updateCredentialSchema) body: z.infer<typeof updateCredentialSchema>,
  ) {
    return this.credentials.update(id, body);
  }

  @Post(':id/test')
  test(@Param('id') id: string) {
    return this.credentials.test(id);
  }

  /**
   * Clears a policy-risk bench (`Credential.bannedAt`). There is no
   * auto-release — a content-policy strike or termination is the platform's
   * own judgment on the content, not a soft rate-limit flag, so it stays
   * benched until a person decides it is safe to post again.
   */
  @Post(':id/unban')
  unban(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.credentials.unban(id, user?.id);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.credentials.remove(id);
  }
}
