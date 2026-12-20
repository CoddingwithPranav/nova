import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Query,
  Patch,
  Post,
  RequestMethod,
  Res,
  Sse,
} from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants.js';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Observable } from 'rxjs';
import { z } from 'zod';
import {
  antigravityCallbackSchema,
  antigravityLoginRequestSchema,
  type AntigravityLoginInput,
  antigravityImageImportSchema,
  antigravityModelSchema,
  antigravityToolResultSchema,
  antigravityTurnSchema,
  createAntigravityConversationSchema,
  updateAntigravityConversationSchema,
} from '@homelab/shared';
import { antigravityModels as listModels } from '@homelab/antigravity';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { AntigravityAccountStore } from './account-store.js';
import { GatewayService } from '../gateway/gateway.service.js';
import { AntigravityChatService, type StreamEvent } from './chat.service.js';
import { AntigravityConversationsService } from './conversations.service.js';
import { AntigravityImagesService } from './images.service.js';
import { AntigravityOAuthService } from './oauth.service.js';

/**
 * An SSE route that takes a POST.
 *
 * Nest's `@Sse` is GET by default, which is right for a broadcast like
 * `/jobs/stream` and wrong for a turn: a turn carries a body and mutates the
 * conversation, and a GET that does either is a route a browser will prefetch
 * and a proxy will cache.
 */
const SSE_POST = { [METHOD_METADATA]: RequestMethod.POST };

const accountPatchSchema = z.object({
  enabled: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

/**
 * The Antigravity workspace's own surface.
 *
 * Never `@Public()`: the global AuthGuard covers it, and the session cookie is
 * the real boundary. The standalone server guarded these routes with a
 * same-origin header check, which its own maintenance notes admit is not an
 * adequate CSRF defence — so that is dropped rather than ported.
 */
@ApiTags('antigravity')
@Controller('antigravity')
export class AntigravityController {
  constructor(
    private readonly accounts: AntigravityAccountStore,
    private readonly conversations: AntigravityConversationsService,
    private readonly chat: AntigravityChatService,
    private readonly images: AntigravityImagesService,
    private readonly oauth: AntigravityOAuthService,
    private readonly gateway: GatewayService,
  ) {}

  // ─── Connecting ────────────────────────────────────────────────────────────

  /**
   * Begins a Google consent.
   *
   * The reply's `localCallback` is what the page branches on: true and the
   * redirect lands here, so it polls; false and it must come back with the
   * URL. Google fixes the redirect to a loopback port, which is why the third
   * option below is the one a deployed lab wants: not a browser here, but a
   * browser on a machine this lab owns.
   */
  @Post('login')
  async startLogin(@ZodBody(antigravityLoginRequestSchema) body: AntigravityLoginInput) {
    if (body.via !== 'gateway') return this.oauth.start();
    const credentialId = body.credentialId ?? (await this.gateway.defaultCredentialId());
    if (!credentialId) {
      throw new NotFoundException(
        'No AI gateway is configured, so there is no browser to sign in with. Add one in Settings → Gateway, or sign in from your own browser.',
      );
    }
    return this.oauth.startOnGateway(credentialId, body.profile);
  }

  /**
   * The Google profiles the gateway could open the consent page in.
   *
   * Picking one that is already signed in makes consent a single click, in a
   * session Google has seen before — which matters more than convenience:
   * a fresh profile asks for the password, and that is where Google starts
   * asking whether the browser is a robot.
   */
  @Get('login-profiles')
  async loginProfiles(@Query('credentialId') credentialId?: string) {
    const id = credentialId ?? (await this.gateway.defaultCredentialId());
    if (!id) return { profiles: [] };
    return { profiles: await this.gateway.googleProfiles(id) };
  }

  @Get('login/:id')
  async loginStatus(@Param('id') id: string) {
    const status = await this.oauth.statusAsync(id);
    if (!status) throw new NotFoundException('That sign-in is unknown or has expired');
    return status;
  }

  /** The paste-the-redirected-URL route, for a lab with no local browser. */
  @Post('login/callback')
  async completeLogin(@ZodBody(antigravityCallbackSchema) body: { callbackUrl: string }) {
    return this.oauth.complete(body.callbackUrl);
  }

  // ─── Accounts ──────────────────────────────────────────────────────────────

  @Get('accounts')
  async listAccounts() {
    return { data: await this.accounts.list() };
  }

  @Patch('accounts/:id')
  async patchAccount(
    @Param('id') id: string,
    @ZodBody(accountPatchSchema) body: z.infer<typeof accountPatchSchema>,
  ) {
    return this.accounts.patch(id, body);
  }

  /**
   * Disconnects an account and deletes what was said on it.
   *
   * The credential is the account — its sealed refresh token is the whole of
   * it — so removing the row is the sign-out. Its conversations go too: they
   * are pinned to a credential that no longer exists, cannot be continued,
   * and `credentialId` is a plain column, so nothing would have taken them.
   */
  @Delete('accounts/:id')
  async removeAccount(@Param('id') id: string) {
    const conversations = await this.conversations.removeForAccount(id);
    const removed = await this.accounts.remove(id);
    if (!removed) throw new NotFoundException('Account not found');
    return { removed: true, conversations };
  }

  /** Each account's quota, and which one a *new* chat should start on. */
  @Get('readiness')
  async readiness() {
    return this.chat.readiness();
  }

  @Get('accounts/:id/quota')
  async quota(@Param('id') id: string) {
    return { buckets: await this.chat.quota(id) };
  }

  // ─── Models ────────────────────────────────────────────────────────────────

  /**
   * What Antigravity publishes.
   *
   * Read locally from the client library, not from Google — there is no route
   * that lists a *particular account's* entitlement, so this is everything and
   * only a run finds out what an account may use.
   */
  @Get('models')
  models() {
    return {
      data: listModels().map((model) =>
        antigravityModelSchema.parse({
          id: model.id,
          label: model.label,
          agentic: model.agentic,
          reasoningEfforts: model.reasoningEfforts,
        }),
      ),
    };
  }

  // ─── Conversations ─────────────────────────────────────────────────────────

  @Get('conversations')
  async listConversations() {
    return { data: await this.conversations.list() };
  }

  @Post('conversations')
  async createConversation(
    @ZodBody(createAntigravityConversationSchema)
    body: z.infer<typeof createAntigravityConversationSchema>,
  ) {
    return this.conversations.create(body);
  }

  @Get('conversations/:id')
  async getConversation(@Param('id') id: string) {
    return this.conversations.get(id);
  }

  @Patch('conversations/:id')
  async patchConversation(
    @Param('id') id: string,
    @ZodBody(updateAntigravityConversationSchema)
    body: z.infer<typeof updateAntigravityConversationSchema>,
  ) {
    return this.conversations.update(id, body);
  }

  @Delete('conversations/:id')
  async removeConversation(@Param('id') id: string) {
    await this.conversations.remove(id);
    return { removed: true };
  }

  // ─── Turns ─────────────────────────────────────────────────────────────────
  //
  // Each is an SSE stream rather than a Job. A chat turn is the one execution
  // in this lab that cannot go through the job pipeline: a Job returns a
  // result, and what a person watching needs is the tokens as they arrive.

  @Sse('conversations/:id/messages', SSE_POST)
  send(
    @Param('id') id: string,
    @Body() raw: unknown,
  ): Observable<{ data: StreamEvent }> {
    const turn = antigravityTurnSchema.parse(raw);
    return stream(this.chat.send(id, turn));
  }

  @Sse('conversations/:id/regenerate', SSE_POST)
  regenerate(@Param('id') id: string, @Body() raw: unknown): Observable<{ data: StreamEvent }> {
    const turn = antigravityTurnSchema.omit({ content: true }).parse(raw ?? {});
    return stream(this.chat.regenerate(id, turn));
  }

  @Sse('conversations/:id/messages/:messageId/resend', SSE_POST)
  resend(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body() raw: unknown,
  ): Observable<{ data: StreamEvent }> {
    const turn = antigravityTurnSchema.parse(raw);
    return stream(this.chat.resend(id, messageId, turn));
  }

  /**
   * Hands back a function result a person produced.
   *
   * Nothing here evaluates one. The model asks, the conversation pauses, and a
   * human pastes the answer — which is the entire safety model of the tool
   * feature and the reason it is worth having at all.
   */
  @Sse('conversations/:id/tools/:toolCallId/result', SSE_POST)
  submitToolResult(
    @Param('id') id: string,
    @Param('toolCallId') toolCallId: string,
    @Body() raw: unknown,
  ): Observable<{ data: StreamEvent }> {
    const body = antigravityToolResultSchema.parse(raw);
    return stream(
      this.chat.submitToolResult(id, toolCallId, body.name, body.result, {
        ...(body.webSearch !== undefined ? { webSearch: body.webSearch } : {}),
        ...(body.reasoningEffort ? { reasoningEffort: body.reasoningEffort } : {}),
        ...(body.tools ? { tools: body.tools } : {}),
      }),
    );
  }

  // ─── Images ────────────────────────────────────────────────────────────────

  /**
   * Imports a picture from a URL.
   *
   * There is no upload route here: an upload is an ordinary artifact and
   * `POST /artifacts/upload` already does it, guards included. Only the
   * fetching case needs anything of its own, and what it needs is the guarded
   * client plus a check that the bytes really are an image.
   */
  @Post('images/import')
  async importImage(
    @ZodBody(antigravityImageImportSchema) body: { url: string },
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.images.import(body.url, user?.id ?? 'unknown');
  }

  /**
   * What an operator needs to point another tool at this lab.
   *
   * No key is minted or revealed here — the lab's own API keys are in
   * Settings, and the bearer guard already accepts one. The standalone server
   * had to reveal its own generated key because it had no other notion of a
   * caller; this does.
   */
  @Get('access')
  async access(@Res({ passthrough: true }) response: Response) {
    response.setHeader('Cache-Control', 'no-store');
    const accounts = await this.accounts.list();
    return {
      baseUrlPath: '/v1',
      accounts: accounts.map((account) => ({ id: account.id, email: account.email })),
    };
  }
}

/**
 * Bridges an async generator onto the Observable Nest's `@Sse` wants.
 *
 * The cleanup path matters more than the happy one: when the client
 * disconnects, Nest unsubscribes, and `generator.return()` is what runs the
 * service's `finally` — which is where the partial answer gets written down as
 * `stopped`. Without it an abandoned stream would leave the transcript a turn
 * short.
 */
function stream(generator: AsyncGenerator<StreamEvent>): Observable<{ data: StreamEvent }> {
  return new Observable<{ data: StreamEvent }>((subscriber) => {
    let closed = false;

    void (async () => {
      try {
        for await (const event of generator) {
          if (closed) break;
          subscriber.next({ data: event });
        }
        if (!closed) subscriber.complete();
      } catch (error) {
        if (!closed) {
          subscriber.next({
            data: {
              type: 'error',
              message: error instanceof Error ? error.message : 'The turn failed',
              code: null,
            },
          });
          subscriber.complete();
        }
      }
    })();

    return () => {
      closed = true;
      void generator.return(undefined as never).catch(() => undefined);
    };
  });
}
