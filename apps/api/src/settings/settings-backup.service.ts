import { randomBytes } from 'node:crypto';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type {
  ImportMode,
  ImportReport,
  SettingsBackup,
  SettingsBackupReason,
  SettingsDocument,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { SettingsService } from './settings.service.js';

/** How many of each kind are kept. A daily snapshot is a week back; the rest are the newest. */
const KEEP_DAILY = 7;
const KEEP_OTHER = 20;
const DAY_MS = 24 * 60 * 60_000;

/**
 * Snapshots of the Settings page, stored on the lab (docs/settings-backup.md).
 *
 * Each is the whole portable document, secrets included, sealed under the
 * vault key — so a snapshot is as safe at rest as the credentials it copies,
 * and it restores through the same import the file upload uses, onto this lab
 * or, downloaded, onto another.
 */
@Injectable()
export class SettingsBackupService {
  private readonly logger = new Logger(SettingsBackupService.name);
  /** When the daily check last *tried*, so a failing snapshot is not retried every hour. */
  private lastDailyAttempt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly credentials: CredentialsService,
    private readonly settings: SettingsService,
  ) {}

  async list(): Promise<SettingsBackup[]> {
    const rows = await this.prisma.client.settingsBackup.findMany({
      orderBy: { createdAt: 'desc' },
      select: { id: true, createdAt: true, createdBy: true, reason: true, summary: true },
    });
    return rows.map((row) => {
      const summary = (row.summary ?? {}) as { credentials?: number; sections?: string[] };
      return {
        id: row.id,
        createdAt: row.createdAt.toISOString(),
        createdBy: row.createdBy,
        reason: row.reason,
        credentials: summary.credentials ?? 0,
        sections: summary.sections ?? [],
      };
    });
  }

  async create(reason: SettingsBackupReason, createdBy: string | null): Promise<SettingsBackup> {
    const document = await this.settings.exportAll(true);
    // Generated here, not by the database: the id is the seal's AAD, so it
    // has to exist before the seal does — the vault's own rule.
    const id = `sb_${randomBytes(12).toString('hex')}`;
    const sealed = this.credentials.sealBackup(id, document);
    const summary = {
      credentials: document.credentials.length,
      sections: Object.keys(document.labSettings),
    };
    const row = await this.prisma.client.settingsBackup.create({
      data: {
        id,
        reason,
        createdBy,
        summary,
        ciphertext: new Uint8Array(sealed.ciphertext),
        iv: new Uint8Array(sealed.iv),
        authTag: new Uint8Array(sealed.authTag),
        keyId: sealed.keyId,
      },
    });
    this.logger.log(`Settings snapshot ${id} (${reason}): ${summary.credentials} integrations, ${summary.sections.length} sections`);
    await this.prune();
    return {
      id,
      createdAt: row.createdAt.toISOString(),
      createdBy,
      reason,
      credentials: summary.credentials,
      sections: summary.sections,
    };
  }

  /** The snapshot as a file. Without secrets unless asked — the same rule as the export. */
  async document(id: string, includeSecrets: boolean): Promise<SettingsDocument> {
    const document = await this.open(id);
    if (includeSecrets) return document;
    return {
      ...document,
      includesSecrets: false,
      credentials: document.credentials.map(({ secrets: _secrets, ...entry }) => entry),
    };
  }

  /**
   * Restores a snapshot through the ordinary import. A real restore snapshots
   * the current settings first, so every restore can itself be undone.
   */
  async restore(
    id: string,
    options: { mode: ImportMode; dryRun: boolean; excludeTypes: string[]; actor: string | null },
  ): Promise<ImportReport> {
    const document = await this.open(id);
    return this.importWithSnapshot(document, { ...options, exact: true });
  }

  /** Any import that writes — a restore, an uploaded file, a pull — goes through here. */
  async importWithSnapshot(
    document: unknown,
    options: { mode: ImportMode; dryRun: boolean; excludeTypes: string[]; actor: string | null; exact?: boolean },
  ): Promise<ImportReport> {
    let snapshotId: string | null = null;
    if (!options.dryRun) snapshotId = (await this.create('BEFORE_RESTORE', options.actor)).id;
    const report = await this.settings.import(document, options);
    return { ...report, snapshotId };
  }

  async remove(id: string): Promise<{ deleted: boolean }> {
    const result = await this.prisma.client.settingsBackup.deleteMany({ where: { id } });
    return { deleted: result.count > 0 };
  }

  /**
   * One snapshot a day, without anyone remembering to press anything.
   *
   * Hourly check, gated on the last *attempt*: a snapshot that fails (a
   * missing master key, a full disk) is tried again tomorrow, not every hour —
   * the lesson of the earnings pass that re-queued itself 951 times a night.
   */
  @Interval(60 * 60_000)
  async daily(): Promise<void> {
    if (Date.now() - this.lastDailyAttempt < DAY_MS) return;
    try {
      const latest = await this.prisma.client.settingsBackup.findFirst({
        where: { reason: 'DAILY' },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      if (latest && Date.now() - latest.createdAt.getTime() < DAY_MS) {
        this.lastDailyAttempt = latest.createdAt.getTime();
        return;
      }
      this.lastDailyAttempt = Date.now();
      await this.create('DAILY', null);
    } catch (error) {
      this.logger.warn(`Daily settings snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async open(id: string): Promise<SettingsDocument> {
    const row = await this.prisma.client.settingsBackup.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`No settings snapshot ${id}`);
    return this.credentials.openBackup(id, {
      ciphertext: Buffer.from(row.ciphertext),
      iv: Buffer.from(row.iv),
      authTag: Buffer.from(row.authTag),
      keyId: row.keyId,
    }) as SettingsDocument;
  }

  /** Keeps a week of dailies and the newest of everything else. */
  private async prune(): Promise<void> {
    const rows = await this.prisma.client.settingsBackup.findMany({
      orderBy: { createdAt: 'desc' },
      select: { id: true, reason: true },
    });
    const daily = rows.filter((row) => row.reason === 'DAILY').slice(KEEP_DAILY);
    const other = rows.filter((row) => row.reason !== 'DAILY').slice(KEEP_OTHER);
    const doomed = [...daily, ...other].map((row) => row.id);
    if (doomed.length > 0) {
      await this.prisma.client.settingsBackup.deleteMany({ where: { id: { in: doomed } } });
    }
  }
}
