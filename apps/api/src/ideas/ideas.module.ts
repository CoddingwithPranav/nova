import { Module } from '@nestjs/common';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { SchedulesModule } from '../schedules/schedules.module.js';
import { WorkflowsModule } from '../workflows/workflows.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { IdeasController } from './ideas.controller.js';
import { IdeasService } from './ideas.service.js';

/** The daily ideas list: read, save, dismiss, research now (docs/growth-loop.md). */
@Module({
  imports: [SettingsModule, ArtifactsModule, JobsModule, WorkflowsModule, SchedulesModule],
  controllers: [IdeasController],
  providers: [IdeasService],
  exports: [IdeasService],
})
export class IdeasModule {}
