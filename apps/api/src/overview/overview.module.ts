import { Module } from '@nestjs/common';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { SystemModule } from '../system/system.module.js';
import { OverviewController } from './overview.controller.js';
import { OverviewService } from './overview.service.js';

@Module({
  imports: [CredentialsModule, SettingsModule, SystemModule],
  controllers: [OverviewController],
  providers: [OverviewService],
})
export class OverviewModule {}
