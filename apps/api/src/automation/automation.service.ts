import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { LabSettingsService } from '../settings/lab-settings.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { RunsService } from '../workflows/runs.service.js';

/**
 * The lab-wide emergency stop: "Stop all automations" in the dashboard header.
 *
 * `stop` does two things in one action — turns the `automation` lab setting
 * off, so nothing new is admitted or fired (ADR-style split: see the
 * `automationSettingsSchema` doc comment), and cancels every run and job
 * actually in flight right now, reusing the exact same cancellation Nova's
 * `stop_run`/`stop_job` already use (`RunsService.cancel` /
 * `JobsService.cancel`) rather than a second implementation. `resume` only
 * flips the switch back — it never resurrects what `stop` cancelled.
 */
@Injectable()
export class AutomationService {
  private readonly logger = new Logger(AutomationService.name);

  constructor(
    private readonly labSettings: LabSettingsService,
    private readonly prisma: PrismaService,
    private readonly runs: RunsService,
    private readonly jobs: JobsService,
  ) {}

  async stop(actor: string | null): Promise<{ cancelledRuns: number; cancelledJobs: number }> {
    await this.labSettings.update({ automation: { enabled: false } }, actor);

    const activeRuns = await this.prisma.client.workflowRun.findMany({
      where: { status: { in: ['QUEUED', 'RUNNING'] } },
      select: { id: true },
    });
    let cancelledRuns = 0;
    for (const run of activeRuns) {
      try {
        await this.runs.cancel(run.id);
        cancelledRuns += 1;
      } catch (error) {
        // A run may settle on its own between the query above and this call —
        // an ordinary race, not a reason to stop cancelling the rest.
        this.logger.warn(`Could not cancel run ${run.id}`, { error: String(error) });
      }
    }

    // Jobs tied to a node run are cancelled as part of their WorkflowRun
    // above; only a manual tool run (`nodeRunId: null`) needs its own call.
    const orphanJobs = await this.prisma.client.job.findMany({
      where: { status: { in: ['QUEUED', 'RESERVED', 'RUNNING', 'WAITING'] }, nodeRunId: null },
      select: { id: true },
    });
    let cancelledJobs = 0;
    for (const job of orphanJobs) {
      try {
        await this.jobs.cancel(job.id);
        cancelledJobs += 1;
      } catch (error) {
        this.logger.warn(`Could not cancel job ${job.id}`, { error: String(error) });
      }
    }

    this.logger.warn(`Stopped all automations: cancelled ${cancelledRuns} run(s), ${cancelledJobs} job(s)`);
    return { cancelledRuns, cancelledJobs };
  }

  async resume(actor: string | null): Promise<void> {
    await this.labSettings.update({ automation: { enabled: true } }, actor);
  }
}
