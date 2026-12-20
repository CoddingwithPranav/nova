import { Controller, Get, Param, Post, UnauthorizedException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { bulkDeleteRunsSchema, listRunsQuerySchema, purgeRunsSchema } from '@homelab/shared';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { RunsService } from './runs.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { Internal } from '../auth/internal-token.js';
import type { AuthenticatedUser } from '../auth/auth.guard.js';

@ApiTags('runs')
@Controller('runs')
export class RunsController {
  constructor(private readonly runs: RunsService) {}

  /** Before ':id', so the literal path is not captured as an id. */
  @Get('stats')
  stats() {
    return this.runs.stats();
  }

  @Get()
  list(@ZodQuery(listRunsQuerySchema) query: ReturnType<typeof listRunsQuerySchema.parse>) {
    return this.runs.list(query);
  }

  /**
   * POST to a literal path rather than DELETE with a body, and above ':id'.
   * Same reasoning as `POST /artifacts/bulk-delete`.
   */
  @Post('bulk-delete')
  removeMany(@ZodBody(bulkDeleteRunsSchema) body: ReturnType<typeof bulkDeleteRunsSchema.parse>) {
    return this.runs.removeMany(body.ids);
  }

  /** The count a purge would remove. Nothing is deleted. */
  @Post('purge/preview')
  purgePreview(@ZodBody(purgeRunsSchema) body: ReturnType<typeof purgeRunsSchema.parse>) {
    return this.runs.purgePreview(body);
  }

  @Post('purge')
  purge(@ZodBody(purgeRunsSchema) body: ReturnType<typeof purgeRunsSchema.parse>) {
    return this.runs.purge(body);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.runs.findOne(id);
  }

  /** The run's publishers against their accounts' daily limits right now, with a warning for any that would be skipped. */
  @Get(':id/publishing-preview')
  publishingPreview(@Param('id') id: string) {
    return this.runs.publishingPreview(id);
  }

  @Post(':id/cancel')
  cancel(@Param('id') id: string) {
    return this.runs.cancel(id);
  }

  /**
   * The automatic re-run of a transiently-failed run (ADR 0034).
   *
   * `@Internal()` because the caller is the worker's leader sweep, which has
   * no API key. The same service call the operator's button makes: there is
   * one implementation of ADR 0022's reset, not two. Declared before
   * ':id/…' routes so the literal segment wins.
   */
  @Internal()
  @Post(':id/retry-failed-external')
  retryFailedExternal(@Param('id') id: string) {
    return this.runs.retryFailed(id);
  }

  /** Re-runs the failed nodes and their collateral, keeping every completed output. */
  @Post(':id/retry-failed')
  retryFailed(@Param('id') id: string) {
    return this.runs.retryFailed(id);
  }

  /** Takes every file the run made out of the Bin's one-day clock. */
  @Post(':id/keep-files')
  keepFiles(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.runs.keepFiles(id, describeActor(user));
  }
}

/** The audit line's actor — JobEvent has no actor column, so this string is the attribution. */
function describeActor(user: AuthenticatedUser | undefined): string {
  if (!user) throw new UnauthorizedException();
  return `${user.email} (${user.via})`;
}
