import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@homelab/db';
import { addItem, makeId } from '@homelab/timeline';
import {
  ASPECTS,
  NEUTRAL_FILTERS,
  textStyleSchema,
  type Aspect,
  type MediaItem,
  type TextItem,
  EDITOR_RENDER_TOOL_ID,
  aspectOf,
  durationOf,
  emptyTimeline,
  timelineSchema,
  type CreateEditProject,
  type EditProject,
  type EditProjectSummary,
  type ExportEditProject,
  type JobDto,
  type Timeline,
  type UpdateEditProject,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { ArtifactsService } from '../artifacts/artifacts.service.js';
import { MediaInfoService } from '../artifacts/media-info.service.js';

type Row = {
  id: string;
  name: string;
  aspect: string;
  timeline: unknown;
  version: number;
  posterArtifactId: string | null;
  ideaId: string | null;
  lastExportJobId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Editor projects (docs/editor.md, ADR 0041). The row holds the timeline
 * document; this service validates it on the way in, locks it by `version`,
 * and keeps every file it references so no retention sweep bins a clip the
 * operator is still cutting. An export is an ordinary Job — the service only
 * hands `editor.render` the saved document.
 */
@Injectable()
export class EditorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly artifacts: ArtifactsService,
    private readonly mediaInfo: MediaInfoService,
  ) {}

  async list(): Promise<EditProjectSummary[]> {
    const rows = await this.prisma.client.editProject.findMany({ orderBy: { updatedAt: 'desc' }, take: 200 });
    return rows.map((row) => {
      const { timeline, ...rest } = toDto(row);
      return { ...rest, durationSeconds: durationOf(timeline) / timeline.fps, itemCount: timeline.items.length };
    });
  }

  async get(id: string): Promise<EditProject> {
    const row = await this.prisma.client.editProject.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`No editor project ${id}`);
    return toDto(row);
  }

  async create(input: CreateEditProject): Promise<EditProject> {
    const timeline = input.timeline ?? emptyTimeline(input.aspect, input.fps);
    await this.keepReferenced(timeline);
    const row = await this.prisma.client.editProject.create({
      data: {
        name: input.name,
        aspect: aspectOf(timeline) ?? input.aspect,
        timeline: timeline as unknown as Prisma.InputJsonValue,
        ideaId: input.ideaId ?? null,
      },
    });
    return toDto(row);
  }

  /**
   * A compare-and-swap on `version`: the edit must have been made against the
   * row as it is now. Two tabs autosaving over each other is the failure this
   * refuses — the loser gets a 409 and the current version, not a lost edit.
   */
  async update(id: string, input: UpdateEditProject): Promise<EditProject> {
    const data: Prisma.EditProjectUpdateManyMutationInput = { version: { increment: 1 } };
    if (input.name !== undefined) data.name = input.name;
    if (input.posterArtifactId !== undefined) data.posterArtifactId = input.posterArtifactId;
    if (input.timeline) {
      data.timeline = input.timeline as unknown as Prisma.InputJsonValue;
      data.aspect = aspectOf(input.timeline) ?? 'custom';
      await this.keepReferenced(input.timeline);
    }
    const result = await this.prisma.client.editProject.updateMany({ where: { id, version: input.version }, data });
    if (result.count === 0) {
      const current = await this.prisma.client.editProject.findUnique({ where: { id } });
      if (!current) throw new NotFoundException(`No editor project ${id}`);
      throw new ConflictException({ message: 'This project was changed somewhere else', current: toDto(current) });
    }
    return this.get(id);
  }

  /**
   * A project put together from files, for Nova (docs/editor.md): clips and
   * stills end to end on the main track in the order given, one music bed under
   * all of it (faded out at the end), and an optional title over the start.
   * Lengths come from each file's probe. Nothing is generated or rendered —
   * it is a document, so it asks nobody; exporting it is a separate Job.
   */
  async assemble(input: { name: string; aspect: Aspect; clips: string[]; music?: string; title?: string; stillSeconds?: number }): Promise<EditProject & { skipped: string[] }> {
    let timeline = emptyTimeline(input.aspect, 30);
    const fps = timeline.fps;
    const rows = await this.prisma.client.artifact.findMany({
      where: { id: { in: [...input.clips, ...(input.music ? [input.music] : [])] } },
      select: { id: true, kind: true, filename: true, status: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const skipped: string[] = [];
    let cursor = 0;
    for (const id of input.clips) {
      const row = byId.get(id);
      if (!row || row.status !== 'READY' || (row.kind !== 'VIDEO' && row.kind !== 'IMAGE')) {
        skipped.push(`${id}: not a ready video or picture`);
        continue;
      }
      const probe = row.kind === 'VIDEO' ? await this.mediaInfo.probe(id).catch(() => null) : null;
      const source = probe?.durationSeconds ? Math.max(1, Math.round(probe.durationSeconds * fps)) : undefined;
      const duration = row.kind === 'IMAGE' ? Math.round((input.stillSeconds ?? 3) * fps) : (source ?? fps * 5);
      timeline = addItem(timeline, mediaItem(id, row.kind === 'VIDEO' ? 'video' : 'image', 'v1', cursor, duration, source, row.filename));
      cursor += duration;
    }
    if (input.music) {
      const row = byId.get(input.music);
      if (!row || row.status !== 'READY' || (row.kind !== 'AUDIO' && row.kind !== 'VIDEO')) skipped.push(`${input.music}: not a ready sound`);
      else if (cursor > 0) {
        const probe = await this.mediaInfo.probe(input.music).catch(() => null);
        const source = probe?.durationSeconds ? Math.round(probe.durationSeconds * fps) : undefined;
        const bed = mediaItem(input.music, 'audio', 'a1', 0, Math.min(cursor, source ?? cursor), source, row.filename);
        timeline = addItem(timeline, { ...bed, volume: 0.6, fadeOutFrames: Math.min(fps * 2, Math.floor(bed.durationInFrames / 2)) });
      }
    }
    if (input.title?.trim() && cursor > 0) {
      const title: TextItem = {
        id: makeId('t'), trackId: 't1', from: 0, durationInFrames: Math.min(cursor, fps * 3), type: 'text', text: input.title.trim().slice(0, 200),
        style: textStyleSchema.parse({ size: 100, animation: 'pop' }), transform: { x: 0, y: Math.round(-timeline.height * 0.25), scale: 1, rotation: 0, opacity: 1 }, keyframes: {},
      };
      timeline = addItem(timeline, title);
    }
    const project = await this.create({ name: input.name, aspect: input.aspect, fps: 30, timeline });
    return { ...project, skipped };
  }

  async remove(id: string): Promise<{ deleted: boolean }> {
    const result = await this.prisma.client.editProject.deleteMany({ where: { id } });
    return { deleted: result.count > 0 };
  }

  /** Queues `editor.render` with the saved document. Refuses a timeline that is still generating. */
  async export(id: string, input: ExportEditProject, userId?: string): Promise<JobDto> {
    const project = await this.get(id);
    const pending = project.timeline.items.filter((i) => i.type === 'pending');
    if (pending.length) throw new ConflictException(`${pending.length} item(s) are still generating or failed — finish or remove them before exporting`);
    if (project.timeline.items.length === 0) throw new ConflictException('The timeline is empty');
    const job = await this.jobs.create(
      {
        toolId: EDITOR_RENDER_TOOL_ID,
        input: { timeline: project.timeline, quality: input.quality, format: input.format, filename: project.name },
      } as Parameters<JobsService['create']>[0],
      userId,
    );
    await this.prisma.client.editProject.update({ where: { id }, data: { lastExportJobId: job.id } });
    return job;
  }

  private async keepReferenced(timeline: Timeline): Promise<void> {
    const ids = [...new Set(timeline.items.flatMap((i) => (i.type === 'media' ? [i.assetId] : [])))];
    // `keep` skips rows already kept, so an autosave with nothing new writes nothing.
    if (ids.length) await this.artifacts.keep(ids, true, 'editor');
  }
}

function toDto(row: Row): EditProject {
  const parsed = timelineSchema.safeParse(row.timeline);
  // A document that no longer parses (a schema change, a hand edit) opens as
  // an empty one of the same size rather than 500ing the whole page.
  const aspect = (row.aspect in ASPECTS ? row.aspect : '9:16') as keyof typeof ASPECTS;
  return {
    id: row.id,
    name: row.name,
    aspect: row.aspect,
    timeline: parsed.success ? parsed.data : emptyTimeline(aspect),
    version: row.version,
    posterArtifactId: row.posterArtifactId,
    ideaId: row.ideaId,
    lastExportJobId: row.lastExportJobId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mediaItem(assetId: string, mediaKind: MediaItem['mediaKind'], trackId: string, from: number, duration: number, source: number | undefined, label: string): MediaItem {
  return {
    id: makeId(), trackId, from, durationInFrames: Math.max(1, duration), type: 'media', mediaKind, assetId, sourceInFrames: 0,
    ...(source && mediaKind !== 'image' ? { sourceDurationInFrames: source } : {}),
    speed: 1, volume: 1, fadeInFrames: 0, fadeOutFrames: 0,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }, crop: { left: 0, top: 0, right: 0, bottom: 0 },
    filters: NEUTRAL_FILTERS, keyframes: {}, label,
  };
}
