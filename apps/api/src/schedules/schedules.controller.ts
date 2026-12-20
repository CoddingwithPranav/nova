import { Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createScheduleSchema, timetableSchema, updateScheduleSchema } from '@homelab/shared';
import type { z } from 'zod';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { SchedulesService } from './schedules.service.js';

@ApiTags('schedules')
@Controller()
export class SchedulesController {
  constructor(private readonly schedules: SchedulesService) {}

  /** Declared before `:id` routes so "schedules" is not read as one. */
  @Get('schedules')
  listAll() {
    return this.schedules.listAll();
  }

  /** Every listed automation as one seat of a rotation (Automation page → Timetable). */
  @Post('schedules/timetable')
  timetable(@ZodBody(timetableSchema) body: z.infer<typeof timetableSchema>) {
    return this.schedules.applyTimetable(body);
  }

  @Get('workflows/:id/schedules')
  list(@Param('id') workflowId: string) {
    return this.schedules.listForWorkflow(workflowId);
  }

  @Post('workflows/:id/schedules')
  create(
    @Param('id') workflowId: string,
    @ZodBody(createScheduleSchema) body: z.infer<typeof createScheduleSchema>,
  ) {
    return this.schedules.create(workflowId, body);
  }

  @Patch('schedules/:id')
  update(
    @Param('id') id: string,
    @ZodBody(updateScheduleSchema) body: z.infer<typeof updateScheduleSchema>,
  ) {
    return this.schedules.update(id, body);
  }

  @Post('schedules/:id/run-now')
  runNow(@Param('id') id: string) {
    return this.schedules.runNow(id);
  }

  @Delete('schedules/:id')
  async remove(@Param('id') id: string) {
    await this.schedules.remove(id);
    return { deleted: true };
  }
}
