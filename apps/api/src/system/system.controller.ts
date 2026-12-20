import { Controller, Get, Param, Post, Query, Sse } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { map, type Observable } from 'rxjs';
import type { SystemMetrics } from '@homelab/shared';
import { SystemService } from './system.service.js';
import { ResourcesService } from './resources.service.js';
import { FlowCapacityService } from './flow-capacity.service.js';
import { DockerService } from './docker.service.js';
import { DeployStatusService } from './deploy-status.service.js';
import type { DockerUsage } from '@homelab/shared';

@ApiTags('system')
@Controller('system')
export class SystemController {
  constructor(
    private readonly system: SystemService,
    private readonly resources: ResourcesService,
    private readonly flow: FlowCapacityService,
    private readonly docker: DockerService,
    private readonly deploys: DeployStatusService,
  ) {}

  /** The deploy in progress or just finished, as `deploy.sh` reports it — the vitals rail shows it in place of the GPU. */
  @Get('deploy')
  deploy() {
    return this.deploys.read();
  }

  @Get('metrics')
  metrics() {
    return this.system.current();
  }

  @Sse('stream')
  stream(): Observable<{ data: SystemMetrics }> {
    return this.system.asObservable().pipe(map((metrics) => ({ data: metrics })));
  }

  /**
   * The scheduler's view: budget, live reservations, what is blocked and why,
   * next to the machine's own readings.
   */
  /**
   * The remote worker pools — which accounts exist, which are busy, and what is
   * queued behind them. The answer to "why is my second video not starting".
   */
  @Get('workers')
  workers() {
    return this.resources.workers();
  }

  @Get('resources')
  async resourcesState() {
    const [state, queue] = await Promise.all([
      this.resources.state(),
      this.resources.queueDepth(),
    ]);
    return { ...state, queue };
  }

  /**
   * Flow's video capacity: the gateway's pacing state, what the lab has spent,
   * and the last credit read. Cheap — polled by the System page.
   */
  @Get('flow')
  flowCapacity() {
    return this.flow.read();
  }

  /** The slow half: read every account's credit balance now. Minutes, not milliseconds. */
  @Post('flow/:credentialId/credits')
  flowCredits(@Param('credentialId') credentialId: string) {
    return this.flow.readCredits(credentialId);
  }

  /**
   * What Docker is holding on this host, through the housekeeper. `configured:
   * false` on a lab with no housekeeper — a laptop, or a compose file that
   * predates it — so the panel hides the card rather than showing an error.
   */
  @Get('docker')
  async docker_(): Promise<{ configured: boolean; usage: DockerUsage | null; notice: string | null }> {
    if (!this.docker.configured) return { configured: false, usage: null, notice: null };
    try {
      return { configured: true, usage: await this.docker.usage(), notice: null };
    } catch (cause) {
      return { configured: true, usage: null, notice: (cause as Error).message };
    }
  }

  /** Reclaim build cache above the reserved floor and images no container uses. */
  @Post('docker/prune')
  pruneDocker() {
    return this.docker.prune();
  }

  @Get('history')
  history(@Query('hours') hours?: string) {
    const parsed = Number(hours);
    return this.system.history(Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 24) : 6);
  }
}
