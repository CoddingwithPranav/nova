import { Module } from '@nestjs/common';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { GatewayModule } from '../gateway/gateway.module.js';
import { AntigravityAccountStore } from './account-store.js';
import { AntigravityChatService } from './chat.service.js';
import { AntigravityController } from './antigravity.controller.js';
import { AntigravityConversationsService } from './conversations.service.js';
import { AntigravityImagesService } from './images.service.js';
import { AntigravityOAuthService } from './oauth.service.js';
import { AntigravityOpenAIController } from './openai.controller.js';

/**
 * Google Antigravity: the workspace, and the OpenAI-compatible surface.
 *
 * Two controllers on purpose. One is the dashboard's, behind the session
 * cookie; the other is a compatibility layer any OpenAI SDK can point at,
 * behind the same API-key guard every other route uses. They share the
 * transport and the account store, so there is no second place an account is
 * described or a request is shaped.
 */
@Module({
  // The gateway lends its browser for an OAuth consent on a deployed lab,
  // where Google's fixed loopback redirect reaches no other machine.
  imports: [PrismaModule, CredentialsModule, ArtifactsModule, GatewayModule],
  controllers: [AntigravityController, AntigravityOpenAIController],
  providers: [
    AntigravityAccountStore,
    AntigravityOAuthService,
    AntigravityConversationsService,
    AntigravityImagesService,
    AntigravityChatService,
  ],
  // Nova runs on the same accounts, and an account must be described in one
  // place: two stores would mean two ideas of which are usable.
  exports: [AntigravityAccountStore],
})
export class AntigravityModule {}
