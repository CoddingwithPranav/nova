import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { WorkflowsService } from './workflows.service.js';

/**
 * Deletes Nova's drafts nobody saved.
 *
 * A graph Nova writes for one request runs as a draft so a one-off question
 * does not leave a permanent automation behind; this is the other half,
 * hourly, for drafts past their expiry. A draft with a run in flight is left
 * for the next pass (`deleteDrafts` refuses it).
 */
@Injectable()
export class DraftSweeper {
  private readonly logger = new Logger(DraftSweeper.name);

  constructor(private readonly workflows: WorkflowsService) {}

  @Interval(60 * 60_000)
  async sweep(): Promise<void> {
    try {
      const deleted = await this.workflows.deleteDrafts({ expiredBefore: new Date() });
      if (deleted > 0) this.logger.log(`Deleted ${deleted} expired draft automation(s)`);
    } catch (error) {
      this.logger.warn(`Draft sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
