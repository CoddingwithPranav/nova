import { Module } from '@nestjs/common';
import { SystemController } from './system.controller.js';
import { SystemService } from './system.service.js';
import { ResourcesService } from './resources.service.js';
import { FlowCapacityService } from './flow-capacity.service.js';
import { DockerService } from './docker.service.js';
import { DeployStatusService } from './deploy-status.service.js';
import { CredentialsModule } from '../credentials/credentials.module.js';

@Module({
  imports: [CredentialsModule],
  controllers: [SystemController],
  providers: [SystemService, ResourcesService, FlowCapacityService, DockerService, DeployStatusService],
  exports: [SystemService, ResourcesService, FlowCapacityService],
})
export class SystemModule {}
