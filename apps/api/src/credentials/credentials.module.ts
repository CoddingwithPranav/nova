import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module.js';
import { CredentialsController } from './credentials.controller.js';
import { CredentialsService } from './credentials.service.js';
import { OAuthService } from './oauth.service.js';

/**
 * Imports the queue module for its Redis connection, which holds the
 * single-use `state` nonce between the start of an OAuth connection and the
 * provider's callback.
 */
@Module({
  imports: [QueueModule],
  controllers: [CredentialsController],
  providers: [CredentialsService, OAuthService],
  // Exported because WorkflowsService needs the vault's id set to validate a
  // graph's credential references at save and at run, and the options module
  // needs to open a credential to load a provider's live model list.
  exports: [CredentialsService],
})
export class CredentialsModule {}
