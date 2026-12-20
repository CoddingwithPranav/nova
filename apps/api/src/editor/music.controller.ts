import { Controller, Get, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  musicImportSchema,
  musicSearchQuerySchema,
  musicTrendingQuerySchema,
} from '@homelab/shared';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { MusicService } from './music.service.js';

/** The Music tab's search, charts and import (docs/editor.md, Music). */
@ApiTags('editor')
@Controller('editor/music')
export class MusicController {
  constructor(private readonly music: MusicService) {}

  @Get('search')
  search(@ZodQuery(musicSearchQuerySchema) query: z.infer<typeof musicSearchQuerySchema>) {
    return this.music.search(query.q, query.rights, query.page);
  }

  @Get('trending')
  trending(@ZodQuery(musicTrendingQuerySchema) query: z.infer<typeof musicTrendingQuerySchema>) {
    return this.music.trending(query.list, query.genre);
  }

  @Post('import')
  import(
    @ZodBody(musicImportSchema) body: z.infer<typeof musicImportSchema>,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.music.import(body.source, body.id, user?.id ?? 'unknown');
  }
}
