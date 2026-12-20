import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { isMiniApp, type SavedAppDto } from '@homelab/shared';
import { ArtifactsService } from '../artifacts/artifacts.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** The tool behind "Fix a bug" (tools/product/src/miniapp.ts). */
export const FIX_TOOL = 'product.miniapp.fix';

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

type Row = {
  id: string;
  artifactId: string;
  name: string;
  createdAt: Date;
  lastOpenedAt: Date | null;
  openCount: number;
  fixJobId: string | null;
  fixError: string | null;
  previousArtifactId: string | null;
  artifact: { bytes: bigint };
};

/**
 * Saved mini apps (docs/tools/product.md, Apps). A row points at an HTML
 * artifact; saving keeps that artifact so the Bin never takes it.
 *
 * A fix is an ordinary Job (`product.miniapp.fix`), so it inherits admission,
 * retries and the account pool. Its result is taken up on the next *read* —
 * `settleFixes` — rather than by a hook in the worker: a phone that closed
 * before the fix finished still finds the new version the next time it asks.
 */
@Injectable()
export class SavedAppsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly artifacts: ArtifactsService,
    private readonly jobs: JobsService,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  async list(): Promise<SavedAppDto[]> {
    await this.settleFixes();
    const rows = await this.db.savedApp.findMany({
      include: { artifact: { select: { bytes: true } } },
      orderBy: [{ lastOpenedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
    });
    return rows.map(toDto);
  }

  /** Idempotent: saving an app twice renames it at most. */
  async save(artifactId: string, name: string | undefined, actor: string): Promise<SavedAppDto> {
    const artifact = await this.db.artifact.findUnique({
      where: { id: artifactId },
      select: { id: true, status: true, mimeType: true, filename: true, metadata: true },
    });
    if (!artifact) throw new NotFoundException(`No file ${artifactId}`);
    const metadata = (artifact.metadata ?? {}) as Record<string, unknown>;
    if (artifact.status !== 'READY' || !isMiniApp({ metadata, mimeType: artifact.mimeType })) {
      throw new BadRequestException('Only an app made by Build Mini App can be saved as an app.');
    }
    const fallback = typeof metadata['product'] === 'string' ? (metadata['product'] as string) : artifact.filename.replace(/\.html?$/i, '');
    const row = await this.db.savedApp.upsert({
      where: { artifactId },
      create: { artifactId, name: (name ?? fallback).slice(0, 80) },
      update: name ? { name } : {},
      include: { artifact: { select: { bytes: true } } },
    });
    await this.artifacts.keep([artifactId], true, actor);
    return toDto(row);
  }

  async rename(id: string, name: string): Promise<SavedAppDto> {
    await this.find(id);
    return toDto(await this.db.savedApp.update({ where: { id }, data: { name }, include: { artifact: { select: { bytes: true } } } }));
  }

  /** Unsaves the app. Its file stays in Files, kept. */
  async remove(id: string): Promise<void> {
    await this.find(id);
    await this.db.savedApp.delete({ where: { id } });
  }

  async opened(id: string): Promise<void> {
    await this.db.savedApp.updateMany({ where: { id }, data: { lastOpenedAt: new Date(), openCount: { increment: 1 } } });
  }

  /** Queues the fix as a Job; the app switches to its result when it completes. */
  async fix(id: string, problem: string, userId: string | undefined): Promise<SavedAppDto> {
    const row = await this.find(id);
    if (row.fixJobId) {
      const running = await this.db.job.findUnique({ where: { id: row.fixJobId }, select: { status: true } });
      if (running && !TERMINAL.has(running.status)) throw new ConflictException('A fix for this app is already being made.');
    }
    const job = await this.jobs.create({ toolId: FIX_TOOL, input: { app: row.artifactId, problem }, priority: 3 }, userId);
    return toDto(
      await this.db.savedApp.update({ where: { id }, data: { fixJobId: job.id, fixError: null }, include: { artifact: { select: { bytes: true } } } }),
    );
  }

  /** Puts the version before the last fix back — and the fix becomes the one Undo returns to. */
  async undo(id: string): Promise<SavedAppDto> {
    const row = await this.find(id);
    if (!row.previousArtifactId) throw new BadRequestException('There is no earlier version to go back to.');
    const previous = await this.db.artifact.findUnique({ where: { id: row.previousArtifactId }, select: { status: true } });
    if (previous?.status !== 'READY') throw new BadRequestException('The earlier version is no longer stored.');
    return toDto(
      await this.db.savedApp.update({
        where: { id },
        data: { artifactId: row.previousArtifactId, previousArtifactId: row.artifactId },
        include: { artifact: { select: { bytes: true } } },
      }),
    );
  }

  /**
   * Takes up every fix that has ended: a completed one becomes the app (the
   * old version kept for Undo), a failed one leaves its reason on the app.
   */
  async settleFixes(): Promise<void> {
    const pending = await this.db.savedApp.findMany({ where: { fixJobId: { not: null } }, select: { id: true, artifactId: true, fixJobId: true } });
    if (pending.length === 0) return;
    const jobs = await this.db.job.findMany({
      where: { id: { in: pending.map((row) => row.fixJobId!) } },
      select: { id: true, status: true, error: true, artifacts: { select: { id: true, status: true, mimeType: true, metadata: true } } },
    });
    const byId = new Map(jobs.map((job) => [job.id, job]));
    for (const row of pending) {
      const job = byId.get(row.fixJobId!);
      if (job && !TERMINAL.has(job.status)) continue;
      const made = job?.artifacts.find(
        (artifact) => artifact.status === 'READY' && isMiniApp({ metadata: artifact.metadata as Record<string, unknown> | null, mimeType: artifact.mimeType }),
      );
      if (job?.status === 'COMPLETED' && made) {
        // Conditional on the fix still being this row's, so two readers
        // settling at once cannot swap twice.
        const swapped = await this.db.savedApp.updateMany({
          where: { id: row.id, fixJobId: row.fixJobId },
          data: { artifactId: made.id, previousArtifactId: row.artifactId, fixJobId: null, fixError: null },
        });
        if (swapped.count > 0) await this.artifacts.keep([made.id], true, 'saved app fix');
        continue;
      }
      await this.db.savedApp.updateMany({
        where: { id: row.id, fixJobId: row.fixJobId },
        data: { fixJobId: null, fixError: (job?.error ?? (job ? `The fix ended ${job.status.toLowerCase()}.` : 'The fix job is gone.')).slice(0, 500) },
      });
    }
  }

  private async find(id: string) {
    const row = await this.db.savedApp.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`No saved app ${id}`);
    return row;
  }
}

function toDto(row: Row): SavedAppDto {
  return {
    id: row.id,
    artifactId: row.artifactId,
    name: row.name,
    bytes: Number(row.artifact.bytes),
    createdAt: row.createdAt.toISOString(),
    lastOpenedAt: row.lastOpenedAt?.toISOString() ?? null,
    openCount: row.openCount,
    fixJobId: row.fixJobId,
    fixError: row.fixError,
    previousArtifactId: row.previousArtifactId,
  };
}
