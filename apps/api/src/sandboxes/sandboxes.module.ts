import { Module } from '@nestjs/common';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { SandboxesController } from './sandboxes.controller.js';
import { SandboxesService } from './sandboxes.service.js';

@Module({
  imports: [CredentialsModule],
  controllers: [SandboxesController],
  providers: [SandboxesService],
})
export class SandboxesModule {}
