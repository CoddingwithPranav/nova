import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { ToolsModule } from '../tools/tools.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { WorkflowsModule } from '../workflows/workflows.module.js';
import { SocialModule } from '../social/social.module.js';
import { AntigravityModule } from '../antigravity/antigravity.module.js';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { SchedulesModule } from '../schedules/schedules.module.js';
import { EditorModule } from '../editor/editor.module.js';
import { McpModule } from '../mcp/mcp.module.js';
import { GatewayModule } from '../gateway/gateway.module.js';
import { SystemModule } from '../system/system.module.js';
import { IdeasModule } from '../ideas/ideas.module.js';
import { NovaController } from './nova.controller.js';
import { NovaConversationsService } from './conversations.service.js';
import { NovaService } from './nova.service.js';
import { NovaToolbox } from './toolbox.js';
import { NovaLabTools } from './lab-tools.js';
import { NovaMemoryService } from './memory.service.js';

/**
 * Nova: the lab's own agent.
 *
 * It imports the feature modules rather than the database, because that is the
 * point — Nova's tools are the services the dashboard already calls, so there
 * is one implementation of "run this workflow" and Nova is simply another
 * caller of it. A Nova that reached for Prisma directly would be a second way
 * to start work, and the lab has a rule against exactly that.
 */
@Module({
  imports: [
    PrismaModule,
    ToolsModule,
    JobsModule,
    WorkflowsModule,
    SocialModule,
    AntigravityModule,
    CredentialsModule,
    SettingsModule,
    SchedulesModule,
    McpModule,
    EditorModule,
    GatewayModule,
    SystemModule,
    IdeasModule,
  ],
  controllers: [NovaController],
  providers: [NovaConversationsService, NovaMemoryService, NovaToolbox, NovaLabTools, NovaService],
  exports: [NovaService, NovaMemoryService],
})
export class NovaModule {}
