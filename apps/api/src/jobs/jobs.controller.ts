import { Controller, Get, Param, Post, Sse } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { map, type Observable } from 'rxjs';
import {
  bulkDeleteJobsSchema,
  createJobSchema,
  listJobsQuerySchema,
  purgeJobsSchema,
  type JobStreamEvent,
} from '@homelab/shared';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { EventsService } from '../events/events.service.js';
import { JobsService } from './jobs.service.js';

@ApiTags('jobs')
@Controller('jobs')
export class JobsController {
  constructor(
    private readonly jobs: JobsService,
    private readonly events: EventsService,
  ) {}

  /**
   * Declared before ':id' so the literal paths are not swallowed by the
   * parameterised route.
   */
  @Sse('stream')
  stream(): Observable<{ data: JobStreamEvent }> {
    return this.events.asObservable().pipe(map((event) => ({ data: event })));
  }

  @Get('stats')
  stats() {
    return this.jobs.stats();
  }

  @Get()
  list(@ZodQuery(listJobsQuerySchema) query: ReturnType<typeof listJobsQuerySchema.parse>) {
    return this.jobs.list(query);
  }

  @Post()
  create(
    @ZodBody(createJobSchema) body: ReturnType<typeof createJobSchema.parse>,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.jobs.create(body, user?.id);
  }

  /**
   * POST rather than DELETE, and declared before ':id'.
   *
   * A body on a DELETE is poorly supported by proxies and by fetch alike, so
   * every bulk deletion in this API is a POST to a literal path — mirroring
   * `POST /artifacts/bulk-delete` and `POST /workflows/bulk-delete`. Being
   * declared above ':id' is what stops Nest reading "bulk-delete" as an id.
   */
  @Post('bulk-delete')
  removeMany(@ZodBody(bulkDeleteJobsSchema) body: ReturnType<typeof bulkDeleteJobsSchema.parse>) {
    return this.jobs.removeMany(body.ids);
  }

  /** The count a purge would remove. Nothing is deleted. */
  @Post('purge/preview')
  purgePreview(@ZodBody(purgeJobsSchema) body: ReturnType<typeof purgeJobsSchema.parse>) {
    return this.jobs.purgePreview(body);
  }

  @Post('purge')
  purge(@ZodBody(purgeJobsSchema) body: ReturnType<typeof purgeJobsSchema.parse>) {
    return this.jobs.purge(body);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.jobs.findOne(id);
  }

  @Post(':id/cancel')
  cancel(@Param('id') id: string) {
    return this.jobs.cancel(id);
  }

  @Post(':id/retry')
  retry(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.jobs.retry(id, user?.id);
  }
}
