import { Injectable } from '@nestjs/common';
import {
  LAB_SETTINGS_SECTIONS,
  resolveLabSettings,
  type LabSettings,
  type LabSettingsUpdate,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Settings → Publishing: the lab's own knobs, as opposed to its credentials.
 *
 * One row per section. The worker re-reads them every sweep, so a save here
 * takes effect within half a minute and never needs a restart.
 */
@Injectable()
export class LabSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(): Promise<LabSettings> {
    return resolveLabSettings(await this.prisma.client.labSetting.findMany());
  }

  /** The sections that have a stored row — set by someone, not defaulted. */
  async storedSections(): Promise<(typeof LAB_SETTINGS_SECTIONS)[number][]> {
    const rows = await this.prisma.client.labSetting.findMany({ select: { key: true } });
    const keys = new Set(rows.map((row) => row.key));
    return LAB_SETTINGS_SECTIONS.filter((section) => keys.has(section));
  }

  /** Puts sections back to their defaults by removing their rows. */
  async reset(sections: readonly string[]): Promise<void> {
    if (sections.length === 0) return;
    await this.prisma.client.labSetting.deleteMany({ where: { key: { in: [...sections] } } });
  }

  /** Merges the update into what is in force, section by section, and returns the result. */
  async update(update: LabSettingsUpdate, actor: string | null): Promise<LabSettings> {
    const current = await this.get();
    await this.prisma.client.$transaction(
      LAB_SETTINGS_SECTIONS.filter((section) => update[section] !== undefined).map((section) => {
        const value = { ...current[section], ...update[section] };
        return this.prisma.client.labSetting.upsert({
          where: { key: section },
          create: { key: section, value, updatedBy: actor },
          update: { value, updatedBy: actor },
        });
      }),
    );
    return this.get();
  }
}
