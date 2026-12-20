import { Controller, Delete, Get, HttpCode, Param, Patch, Post, UnauthorizedException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { fixAppSchema, renameAppSchema, saveAppSchema, type FixAppInput, type RenameAppInput, type SaveAppInput } from '@homelab/shared';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { SavedAppsService } from './saved-apps.service.js';

/** Saved mini apps — the phone's Home → Apps and the web's /apps. */
@ApiTags('saved-apps')
@Controller('saved-apps')
export class SavedAppsController {
  constructor(private readonly apps: SavedAppsService) {}

  @Get()
  list() {
    return this.apps.list();
  }

  @Post()
  save(@ZodBody(saveAppSchema) body: SaveAppInput, @CurrentUser() user?: AuthenticatedUser) {
    return this.apps.save(body.artifactId, body.name, describeActor(user));
  }

  @Patch(':id')
  rename(@Param('id') id: string, @ZodBody(renameAppSchema) body: RenameAppInput) {
    return this.apps.rename(id, body.name);
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    await this.apps.remove(id);
    return { deleted: true };
  }

  /** Fire-and-forget from the players: orders the list by what is used. */
  @Post(':id/opened')
  @HttpCode(204)
  async opened(@Param('id') id: string) {
    await this.apps.opened(id);
  }

  /** "Fix a bug": queues `product.miniapp.fix`; the app switches when it completes. */
  @Post(':id/fix')
  fix(@Param('id') id: string, @ZodBody(fixAppSchema) body: FixAppInput, @CurrentUser() user?: AuthenticatedUser) {
    return this.apps.fix(id, body.problem, user?.id);
  }

  @Post(':id/undo')
  undo(@Param('id') id: string) {
    return this.apps.undo(id);
  }
}

function describeActor(user: AuthenticatedUser | undefined): string {
  if (!user) throw new UnauthorizedException();
  return `${user.email} (${user.via})`;
}
