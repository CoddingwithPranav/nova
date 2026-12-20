import { Module } from '@nestjs/common';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { WorkboardController } from './workboard.controller.js';
import { WorkboardService } from './workboard.service.js';

/** Workboard — the lab's shared project board (docs/workboard.md). */
@Module({
  imports: [ArtifactsModule, SettingsModule],
  controllers: [WorkboardController],
  providers: [WorkboardService],
})
export class WorkboardModule {}
