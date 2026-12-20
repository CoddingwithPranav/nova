import { Module } from '@nestjs/common';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { LabSettingsService } from './lab-settings.service.js';
import { PublishingUsageService } from './publishing-usage.service.js';
import { SettingsController } from './settings.controller.js';
import { SettingsService } from './settings.service.js';
import { SettingsBackupService } from './settings-backup.service.js';

/**
 * Export and import of the whole configuration.
 *
 * Everything it touches goes through CredentialsService, so the vault stays
 * the only thing that opens a secret and this module never sees ciphertext.
 */
@Module({
  imports: [CredentialsModule],
  controllers: [SettingsController],
  providers: [SettingsService, SettingsBackupService, LabSettingsService, PublishingUsageService],
  exports: [LabSettingsService, PublishingUsageService],
})
export class SettingsModule {}
