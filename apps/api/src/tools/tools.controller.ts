import { Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { ToolsService } from './tools.service.js';

const setEnabledSchema = z.object({ enabled: z.boolean() });

@ApiTags('tools')
@Controller('tools')
export class ToolsController {
  constructor(private readonly tools: ToolsService) {}

  @Get()
  list() {
    return this.tools.list();
  }

  @Post('health/refresh')
  async refreshHealth() {
    await this.tools.refreshHealth();
    return this.tools.list();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.tools.findOne(id);
  }

  /** What breaks if this tool is disabled — so the UI can warn before the click. */
  @Get(':id/usages')
  usages(@Param('id') id: string) {
    return this.tools.usages(id);
  }

  @Patch(':id')
  setEnabled(
    @Param('id') id: string,
    @ZodBody(setEnabledSchema) body: z.infer<typeof setEnabledSchema>,
  ) {
    return this.tools.setEnabled(id, body.enabled);
  }
}
