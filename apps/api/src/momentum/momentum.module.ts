import { Module } from '@nestjs/common';
import { AntigravityModule } from '../antigravity/antigravity.module.js';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { GuideService } from './guide.service.js';
import { MomentumController } from './momentum.controller.js';
import { MomentumService } from './momentum.service.js';

/** Momentum — a personal growth adventure, private to each account (docs/momentum.md). */
@Module({
  imports: [AntigravityModule, ArtifactsModule, JobsModule],
  controllers: [MomentumController],
  providers: [MomentumService, GuideService],
})
export class MomentumModule {}
