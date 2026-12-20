import { Module } from '@nestjs/common';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { SavedAppsController } from './saved-apps.controller.js';
import { SavedAppsService } from './saved-apps.service.js';

/** Saved mini apps (docs/tools/product.md, Apps). */
@Module({
  imports: [ArtifactsModule, JobsModule],
  controllers: [SavedAppsController],
  providers: [SavedAppsService],
})
export class SavedAppsModule {}
