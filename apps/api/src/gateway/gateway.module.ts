import { Module } from '@nestjs/common';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { QueueModule } from '../queue/queue.module.js';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { GatewayController } from './gateway.controller.js';
import { GatewayService } from './gateway.service.js';
import { DockerService } from '../system/docker.service.js';

/**
 * The AI gateway's operator surface: its account roster, session import from
 * a desktop, and the display sessions a person signs in through. Imports the
 * queue module for its Redis connection, which holds the single-use import
 * tokens — the same arrangement the OAuth `state` nonce uses.
 */
@Module({
  imports: [CredentialsModule, QueueModule, ArtifactsModule],
  controllers: [GatewayController],
  providers: [GatewayService, DockerService],
  exports: [GatewayService],
})
export class GatewayModule {}
