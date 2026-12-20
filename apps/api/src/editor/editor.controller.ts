import { Controller, Delete, Get, NotFoundException, Param, Post, Put, Res } from '@nestjs/common';
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Response } from 'express';
import { FONTS_DIR } from '@homelab/tool-editor-render';
import { Public } from '../auth/public.decorator.js';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  createEditProjectSchema,
  exportEditProjectSchema,
  updateEditProjectSchema,
  type CreateEditProject,
  type ExportEditProject,
  type UpdateEditProject,
} from '@homelab/shared';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ZodBody, ZodParam } from '../common/zod-validation.pipe.js';
import { EditorService } from './editor.service.js';

const idSchema = z.string().regex(/^[a-z0-9]{20,32}$/);

/** The editor's projects (docs/editor.md). */
@ApiTags('editor')
@Controller('editor/projects')
export class EditorController {
  constructor(private readonly editor: EditorService) {}

  @Get()
  list() {
    return this.editor.list();
  }

  /**
   * The title fonts (`TEXT_FONTS`), for the Player and the Text tab's
   * previews — the same TTFs the export draws with. Public: open-licence
   * files, and a CSS `@font-face` fetch carries no credentials.
   */
  @Public()
  @Get('fonts/:file')
  font(@Param('file') file: string, @Res() res: Response): void {
    if (!/^[A-Za-z0-9._-]+\.ttf$/.test(file)) throw new NotFoundException();
    const path = join(FONTS_DIR, file);
    if (!existsSync(path)) throw new NotFoundException();
    res.setHeader('Content-Type', 'font/ttf');
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.setHeader('Access-Control-Allow-Origin', '*');
    createReadStream(path).pipe(res);
  }

  @Post()
  create(@ZodBody(createEditProjectSchema) body: CreateEditProject) {
    return this.editor.create(body);
  }

  @Get(':id')
  get(@ZodParam('id', idSchema) id: string) {
    return this.editor.get(id);
  }

  /** Autosave. `version` must match the row's, or 409 with the current project. */
  @Put(':id')
  update(@ZodParam('id', idSchema) id: string, @ZodBody(updateEditProjectSchema) body: UpdateEditProject) {
    return this.editor.update(id, body);
  }

  @Delete(':id')
  remove(@ZodParam('id', idSchema) id: string) {
    return this.editor.remove(id);
  }

  /** Queues `editor.render` with the saved timeline; returns the Job. */
  @Post(':id/export')
  export(@ZodParam('id', idSchema) id: string, @ZodBody(exportEditProjectSchema) body: ExportEditProject, @CurrentUser() user?: AuthenticatedUser) {
    return this.editor.export(id, body, user?.id);
  }
}
