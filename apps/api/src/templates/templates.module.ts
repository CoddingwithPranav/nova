import { Module } from '@nestjs/common';
import { WorkflowsModule } from '../workflows/workflows.module.js';
import { TemplatesController } from './templates.controller.js';

@Module({ imports: [WorkflowsModule], controllers: [TemplatesController] })
export class TemplatesModule {}
