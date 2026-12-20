import { Module } from '@nestjs/common';
import { ArtifactsController } from './artifacts.controller.js';
import { ArtifactsService } from './artifacts.service.js';
import { PostersService } from './posters.service.js';
import { MediaInfoService } from './media-info.service.js';
import { ArtifactReconciler } from './artifact-reconciler.service.js';
import { IntermediateSweeper } from './intermediate-sweeper.service.js';
import { StorageCleanupService } from './storage-cleanup.service.js';
import { storageResolverProvider } from './storage-resolver.provider.js';
import { ArchiveService } from './archive.service.js';
import { CredentialsModule } from '../credentials/credentials.module.js';

@Module({
  imports: [CredentialsModule],
  controllers: [ArtifactsController],
  providers: [storageResolverProvider, ArtifactsService, ArtifactReconciler, IntermediateSweeper, PostersService, MediaInfoService, StorageCleanupService, ArchiveService],
  exports: [ArtifactsService, MediaInfoService, storageResolverProvider],
})
export class ArtifactsModule {}
