import { Module } from '@nestjs/common';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { EditorController } from './editor.controller.js';
import { EditorService } from './editor.service.js';
import { MusicController } from './music.controller.js';
import { MusicService } from './music.service.js';

/** Editor projects: the timeline document, autosave with a version lock, export as a Job (docs/editor.md). */
@Module({
  imports: [JobsModule, ArtifactsModule],
  controllers: [MusicController, EditorController],
  providers: [EditorService, MusicService],
  exports: [EditorService],
})
export class EditorModule {}
