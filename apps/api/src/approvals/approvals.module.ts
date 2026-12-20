import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module.js';
import { IdeasModule } from '../ideas/ideas.module.js';
import { GatewayModule } from '../gateway/gateway.module.js';
import { ApprovalsController } from './approvals.controller.js';
import { ApprovalsService } from './approvals.service.js';

@Module({
  // `IdeasModule` for the reel-import review's delivered-gate side effect
  // (reel-to-automation Task 7, amended): `resume()`'s delivered branch calls
  // `IdeasService.automateFromReel`/`discardReelIdea` in-process, in place of
  // the HTTP round trip an earlier version of this task used. No cycle:
  // `IdeasModule` does not import `ApprovalsModule`.
  // `GatewayModule` so a ticked "create a new Facebook Page" on the review
  // card can drive `GatewayService.createChannel` before the post/automation,
  // rather than requiring that as a separate Settings step beforehand.
  imports: [QueueModule, IdeasModule, GatewayModule],
  controllers: [ApprovalsController],
  // Exported because the worker's dispatcher expires abandoned approvals
  // through the same service that records a human decision.
  providers: [ApprovalsService],
  exports: [ApprovalsService],
})
export class ApprovalsModule {}
