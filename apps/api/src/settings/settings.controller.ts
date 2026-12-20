import { BadRequestException, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import { reverseGeocode, searchPlaces } from '@homelab/geo-providers';
import { GuardedHttpClient, loadSsrfPolicy } from '@homelab/http-client';
import { Internal } from '../auth/internal-token.js';
import { SettingsBackupService } from './settings-backup.service.js';
import { ApiTags } from '@nestjs/swagger';
import {
  exportSettingsSchema,
  importSettingsSchema,
  labSettingsPatchSchema,
  restoreBackupSchema,
  type LabSettingsUpdate,
} from '@homelab/shared';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { LabSettingsService } from './lab-settings.service.js';
import { PublishingUsageService } from './publishing-usage.service.js';
import { SettingsService } from './settings.service.js';

@ApiTags('settings')
@Controller('settings')
export class SettingsController {
  constructor(
    private readonly settings: SettingsService,
    private readonly backups: SettingsBackupService,
    private readonly lab: LabSettingsService,
    private readonly publishingUsage: PublishingUsageService,
  ) {}

  /** Publishing pace and storage retention, with defaults filled in. */
  @Get('lab')
  labSettings() {
    return this.lab.get();
  }

  /** Each social account's posts in the last 24 hours and its next free slot. */
  @Get('publishing/usage')
  usage() {
    return this.publishingUsage.usage();
  }

  /** Every post waiting to go out, with its slot and the rule holding it. */
  @Get('publishing/upcoming')
  upcoming() {
    return this.publishingUsage.upcoming();
  }

  @Put('lab')
  updateLabSettings(@ZodBody(labSettingsPatchSchema) body: LabSettingsUpdate, @CurrentUser() user?: AuthenticatedUser) {
    return this.lab.update(body, user?.email || user?.id || null);
  }

  /**
   * POST rather than GET, deliberately.
   *
   * An export with `includeSecrets` produces a body full of live API keys. A
   * GET would put that URL in browser history, in any proxy log along the way,
   * and would make it linkable and prefetchable. A POST body is none of those
   * things, and the request is not idempotent in the sense that matters here —
   * it is a disclosure.
   */
  // `@Internal()` as well as a session or an API key: `pnpm settings:pull`
  // runs this on the server with the lab's own token, so copying nova's
  // settings to a laptop needs no password.
  @Internal()
  @Post('export')
  exportAll(@ZodBody(exportSettingsSchema) body: ReturnType<typeof exportSettingsSchema.parse>) {
    return this.settings.exportAll(body.includeSecrets);
  }

  /**
   * With `dryRun`, reports what would happen and writes nothing. A real
   * import snapshots the current settings first, so it can be undone.
   */
  @Internal()
  @Post('import')
  import(
    @ZodBody(importSettingsSchema) body: ReturnType<typeof importSettingsSchema.parse>,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.backups.importWithSnapshot(body.document, {
      mode: body.mode,
      dryRun: body.dryRun,
      excludeTypes: body.excludeTypes,
      actor: user?.email || user?.name || null,
    });
  }

  /** The guarded client, for the one outbound call this controller makes. */
  private readonly http = new GuardedHttpClient({ policy: loadSsrfPolicy() });

  /** Settings → Places' search: a city name to candidates with their zones. */
  @Get('places/search')
  async searchPlaces(@Query('q') q?: string) {
    const query = q?.trim() ?? '';
    if (query.length < 2) throw new BadRequestException('Type at least two letters of a place name.');
    return { data: await searchPlaces(query.slice(0, 120), { http: this.http, signal: AbortSignal.timeout(15_000) }, 8) };
  }

  /** A browser's coordinates to a named place with its zone, for "This device". */
  @Get('places/reverse')
  async reversePlace(@Query('lat') lat?: string, @Query('lon') lon?: string) {
    const latitude = Number(lat);
    const longitude = Number(lon);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      throw new BadRequestException('Give a latitude and longitude.');
    }
    return reverseGeocode(latitude, longitude, { http: this.http, signal: AbortSignal.timeout(20_000) });
  }

  // ─── Stored snapshots ──────────────────────────────────────────────────────

  @Get('backups')
  listBackups() {
    return this.backups.list();
  }

  @Post('backups')
  createBackup(@CurrentUser() user: AuthenticatedUser | undefined) {
    return this.backups.create('MANUAL', user?.email || user?.name || null);
  }

  /** The snapshot as a file. A POST for the export route's reason: it can carry keys. */
  @Post('backups/:id/export')
  exportBackup(
    @Param('id') id: string,
    @ZodBody(exportSettingsSchema) body: ReturnType<typeof exportSettingsSchema.parse>,
  ) {
    return this.backups.document(id, body.includeSecrets);
  }

  @Post('backups/:id/restore')
  restoreBackup(
    @Param('id') id: string,
    @ZodBody(restoreBackupSchema) body: ReturnType<typeof restoreBackupSchema.parse>,
    @CurrentUser() user: AuthenticatedUser | undefined,
  ) {
    return this.backups.restore(id, { ...body, actor: user?.email || user?.name || null });
  }

  @Delete('backups/:id')
  removeBackup(@Param('id') id: string) {
    return this.backups.remove(id);
  }
}
