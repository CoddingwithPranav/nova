import { Controller, Get, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { bulkDeleteLogsSchema, logQuerySchema, purgeLogsSchema } from '@homelab/shared';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { LogsService } from './logs.service.js';

@ApiTags('logs')
@Controller('logs')
export class LogsController {
  constructor(private readonly logs: LogsService) {}

  @Get()
  query(@ZodQuery(logQuerySchema) query: ReturnType<typeof logQuerySchema.parse>) {
    return this.logs.query(query);
  }

  /**
   * POST to a literal path rather than DELETE with a body, matching every
   * other bulk deletion in this API.
   */
  @Post('bulk-delete')
  removeMany(@ZodBody(bulkDeleteLogsSchema) body: ReturnType<typeof bulkDeleteLogsSchema.parse>) {
    return this.logs.removeMany(body.ids);
  }

  /** The count a purge would remove. Nothing is deleted. */
  @Post('purge/preview')
  purgePreview(@ZodBody(purgeLogsSchema) body: ReturnType<typeof purgeLogsSchema.parse>) {
    return this.logs.purgePreview(body);
  }

  @Post('purge')
  purge(@ZodBody(purgeLogsSchema) body: ReturnType<typeof purgeLogsSchema.parse>) {
    return this.logs.purge(body);
  }
}
