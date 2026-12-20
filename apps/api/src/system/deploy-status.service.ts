import { Injectable } from '@nestjs/common';
import { DEPLOY_STATUS_KEY, deployStatusSchema, type DeployStatus } from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * The deploy in progress, read back from the row `deploy.sh` writes on the
 * host (packages/shared/src/deploy-status.ts). Read-only: only the deploy
 * script writes it, from outside the lab.
 */
@Injectable()
export class DeployStatusService {
  constructor(private readonly prisma: PrismaService) {}

  async read(): Promise<{ status: DeployStatus | null }> {
    const row = await this.prisma.client.labSetting.findUnique({ where: { key: DEPLOY_STATUS_KEY } });
    const parsed = deployStatusSchema.safeParse(row?.value);
    return { status: parsed.success ? parsed.data : null };
  }
}
