import { Injectable } from '@nestjs/common';
import type { DriveOverview, ProductionSummary, StorageStatus, StorageTier } from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { LabSettingsService } from '../settings/lab-settings.service.js';
import { SystemService } from '../system/system.service.js';
import { summariseProduction } from './production.js';
import { folderUrl, groupByPrefix, parseAbout, type DriveAbout } from './drive.js';

/** Drive allows about two requests a second and the archive sweep needs them; the quota changes slowly. */
const DRIVE_CACHE_MS = 5 * 60_000;
const DRIVE_ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress),storageQuota';

/**
 * What each `Artifact.backend` is called on screen, and whether it is a place
 * files are moved *to*. An unknown backend is shown under its own name rather
 * than folded into "other": a tier nobody recognises is exactly the one worth
 * seeing (`docs/storage.md`).
 */
const TIERS: Record<string, { label: string; archive: boolean }> = {
  s3: { label: 'Live store', archive: false },
  local: { label: 'Local disk', archive: false },
  'google-drive': { label: 'Google Drive archive', archive: true },
};

/**
 * The overview's production counts. Narrow selects on four tables, summed in
 * `summariseProduction`; cached for twenty seconds because the header is
 * re-fetched with every page open and the numbers do not move that fast.
 */
@Injectable()
export class OverviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly credentials: CredentialsService,
    private readonly settings: LabSettingsService,
    private readonly system: SystemService,
  ) {}

  private cache: { at: number; value: ProductionSummary } | null = null;
  private driveCache: { at: number; value: DriveOverview } | null = null;

  async production(): Promise<ProductionSummary> {
    if (this.cache && Date.now() - this.cache.at < 20_000) return this.cache.value;

    const dayAgo = new Date(Date.now() - 86_400_000);
    const [artifacts, workflows, runs, posts, running, queued, waiting, failed24h] = await Promise.all([
      this.prisma.client.artifact.findMany({
        where: { status: 'READY', kind: { in: ['VIDEO', 'IMAGE', 'AUDIO'] } },
        select: { kind: true, createdAt: true, metadata: true },
      }),
      this.prisma.client.workflow.findMany({
        select: {
          id: true,
          schedules: { where: { enabled: true }, select: { id: true }, take: 1 },
          runs: { orderBy: { createdAt: 'desc' }, select: { createdAt: true }, take: 1 },
        },
      }),
      this.prisma.client.workflowRun.findMany({
        select: { status: true, createdAt: true, finishedAt: true },
        orderBy: { createdAt: 'desc' },
        take: 2000,
      }),
      this.prisma.client.publishedPost.findMany({ select: { publishedAt: true } }),
      this.prisma.client.job.count({ where: { status: 'RUNNING' } }),
      this.prisma.client.job.count({ where: { status: { in: ['QUEUED', 'RESERVED'] } } }),
      this.prisma.client.job.count({ where: { status: 'WAITING' } }),
      this.prisma.client.job.count({ where: { status: 'FAILED', finishedAt: { gte: dayAgo } } }),
    ]);

    const value = summariseProduction({
      artifacts: artifacts.map((artifact) => ({
        kind: artifact.kind,
        createdAt: artifact.createdAt,
        final: Boolean((artifact.metadata as { final?: unknown } | null)?.final),
      })),
      workflows: workflows.map((workflow) => ({
        id: workflow.id,
        scheduled: workflow.schedules.length > 0,
        lastRunAt: workflow.runs[0]?.createdAt ?? null,
      })),
      runs,
      posts,
      jobs: { running, queued, waiting, failed24h },
    });
    this.cache = { at: Date.now(), value };
    return value;
  }

  /**
   * How much the lab is holding, split by the tier that holds it.
   *
   * One `groupBy` over `backend` rather than a scan: the column *is* the
   * split, so the database answers it. The Bin is a second, narrow count —
   * those files delete themselves and the useful number is how much that
   * frees.
   */
  async storage(): Promise<StorageStatus> {
    const [groups, bin, drive, settings, metrics] = await Promise.all([
      this.prisma.client.artifact.groupBy({
        by: ['backend'],
        where: { status: 'READY' },
        _sum: { bytes: true },
        _count: { _all: true },
      }),
      this.prisma.client.artifact.aggregate({
        where: {
          status: 'READY',
          source: 'JOB',
          job: {
            OR: [
              { nodeRun: { run: { status: { in: ['FAILED', 'CANCELLED'] } } } },
              { nodeRunId: null, testWorkflowId: { not: null } },
            ],
          },
          // A final or a kept file is off the clock, so it is not in the Bin
          // — `metadata.kept` is the only thing that saves a file (ADR 0027).
          NOT: [
            { metadata: { path: ['final'], equals: true } },
            { metadata: { path: ['kept'], equals: true } },
          ],
        },
        _sum: { bytes: true },
        _count: { _all: true },
      }),
      this.credentials.list('google-drive'),
      this.settings.get(),
      this.system.current(),
    ]);

    // `bytes` is a BigInt in Postgres and does not survive JSON, so every
    // count crosses into a plain number here rather than on the way out.
    const tiers: StorageTier[] = groups
      .map((group) => ({
        backend: group.backend,
        label: TIERS[group.backend]?.label ?? group.backend,
        archive: TIERS[group.backend]?.archive ?? false,
        bytes: Number(group._sum.bytes ?? 0n),
        count: group._count._all,
      }))
      .sort((a, b) => b.bytes - a.bytes);

    const connected = drive.find((row) => row.metadata['connectedAt']);

    return {
      tiers,
      total: {
        bytes: tiers.reduce((sum, tier) => sum + tier.bytes, 0),
        count: tiers.reduce((sum, tier) => sum + tier.count, 0),
      },
      bin: { bytes: Number(bin._sum.bytes ?? 0n), count: bin._count._all },
      archive:
        drive.length === 0
          ? null
          : {
              connected: Boolean(connected),
              credentialName: connected?.name ?? null,
              afterDays: settings.storage.archiveAfterDays,
            },
      disks: metrics.disks,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * The Google Drive account behind the archive tier: its quota, and what the
   * lab's folder holds. The folder's contents are the lab's own rows — with
   * the `drive.file` scope that *is* everything Drive would show — so the one
   * Drive request is the quota, cached (`DRIVE_CACHE_MS`).
   */
  async drive(): Promise<DriveOverview> {
    if (this.driveCache && Date.now() - this.driveCache.at < DRIVE_CACHE_MS) return this.driveCache.value;
    const value = await this.readDrive();
    this.driveCache = { at: Date.now(), value };
    return value;
  }

  private async readDrive(): Promise<DriveOverview> {
    const rows = await this.credentials.list('google-drive');
    const connected = rows.find((row) => row.metadata['connectedAt']) ?? null;
    const files = await this.prisma.client.artifact.findMany({
      where: { status: 'READY', backend: 'google-drive' },
      select: { storageKey: true, bytes: true },
    });
    const folderId = connected?.metadata['folderId'] || null;
    const folder: DriveOverview['folder'] = {
      id: folderId,
      name: 'Home Lab archive',
      url: folderUrl(folderId),
      bytes: files.reduce((sum, file) => sum + Number(file.bytes), 0),
      count: files.length,
      groups: groupByPrefix(files),
    };
    const base: DriveOverview = {
      configured: rows.length > 0,
      connected: Boolean(connected),
      credentialName: connected?.name ?? rows[0]?.name ?? null,
      account: null,
      notice: null,
      folder,
      readAt: new Date().toISOString(),
    };
    if (!connected) return { ...base, notice: rows.length > 0 ? 'Press Connect on the Google Drive credential.' : null };

    try {
      const values = await this.credentials.resolve(connected.id, 'google-drive');
      const token = values['accessToken'];
      if (!token) return { ...base, notice: 'The Google Drive credential has no access token; press Connect.' };
      const response = await fetch(DRIVE_ABOUT_URL, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        return {
          ...base,
          notice:
            response.status === 401 || response.status === 403
              ? 'Drive refused the token — press Connect on the Google Drive credential.'
              : `Drive answered ${response.status} to the quota read.`,
        };
      }
      return { ...base, account: parseAbout((await response.json()) as DriveAbout) };
    } catch (cause) {
      return { ...base, notice: `Drive could not be read: ${(cause as Error).message}` };
    }
  }
}
