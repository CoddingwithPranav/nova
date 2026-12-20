import { Module } from '@nestjs/common';
import { JobsModule } from '../jobs/jobs.module.js';
import { SocialController } from './social.controller.js';
import { GrowthService } from './growth.service.js';
import { SocialService } from './social.service.js';

@Module({
  imports: [JobsModule],
  controllers: [SocialController],
  providers: [SocialService, GrowthService],
  // Nova reads published performance through the same service the Growth
  // panel does, rather than growing a second reader of the same rows.
  exports: [GrowthService],
})
export class SocialModule {}
