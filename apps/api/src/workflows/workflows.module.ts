import { DraftSweeper } from './draft-sweeper.service.js';
import { Module } from '@nestjs/common';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { RunsController } from './runs.controller.js';
import { RunsService } from './runs.service.js';
import { WorkflowsController } from './workflows.controller.js';
import { WorkflowsService } from './workflows.service.js';

/**
 * Definitions and runs live in one module because they share the same domain
 * and the same validation; splitting them would only duplicate the graph
 * parsing.
 */
@Module({
  imports: [ArtifactsModule, CredentialsModule, JobsModule, SettingsModule],
  controllers: [WorkflowsController, RunsController],
  providers: [WorkflowsService, RunsService, DraftSweeper],
  exports: [WorkflowsService, RunsService],
})
export class WorkflowsModule {}
