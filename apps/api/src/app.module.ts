import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TemplatesModule } from './templates/templates.module.js';
import { DevicesModule } from './devices/devices.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { SavedAppsModule } from './saved-apps/saved-apps.module.js';
import { WorkboardModule } from './workboard/workboard.module.js';
import { MomentumModule } from './momentum/momentum.module.js';
import { MeModule } from './me/me.module.js';
import { SchedulesModule } from './schedules/schedules.module.js';
import { WebhooksModule } from './webhooks/webhooks.module.js';
import { OptionsModule } from './options/options.module.js';
import { ApprovalsModule } from './approvals/approvals.module.js';
import { CredentialsModule } from './credentials/credentials.module.js';
import { SettingsModule } from './settings/settings.module.js';
import { ArtifactsModule } from './artifacts/artifacts.module.js';
import { AntigravityModule } from './antigravity/antigravity.module.js';
import { NovaModule } from './nova/nova.module.js';
import { AppConfigModule } from './config.module.js';
import { AuthGuard } from './auth/auth.guard.js';
import { AuthModule } from './auth/auth.module.js';
import { HealthController } from './common/health.controller.js';
import { EventsModule } from './events/events.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { LogsModule } from './logs/logs.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { QueueModule } from './queue/queue.module.js';
import { SystemModule } from './system/system.module.js';
import { SandboxesModule } from './sandboxes/sandboxes.module.js';
import { GatewayModule } from './gateway/gateway.module.js';
import { SocialModule } from './social/social.module.js';
import { IdeasModule } from './ideas/ideas.module.js';
import { EditorModule } from './editor/editor.module.js';
import { OverviewModule } from './overview/overview.module.js';
import { ToolsModule } from './tools/tools.module.js';
import { WorkflowsModule } from './workflows/workflows.module.js';
import { AutomationModule } from './automation/automation.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
    AppConfigModule,
    ScheduleModule.forRoot(),
    PrismaModule,
    EventsModule,
    AuthModule,
    QueueModule,
    ToolsModule,
    JobsModule,
    WorkflowsModule,
    ApprovalsModule,
    CredentialsModule,
    SettingsModule,
    OptionsModule,
    WebhooksModule,
    SchedulesModule,
    TemplatesModule,
    DevicesModule,
    NotificationsModule,
    SavedAppsModule,
    WorkboardModule,
    MomentumModule,
    MeModule,
    ArtifactsModule,
    AntigravityModule,
    NovaModule,
    SystemModule,
    SandboxesModule,
    GatewayModule,
    SocialModule,
    IdeasModule,
    EditorModule,
    OverviewModule,
    LogsModule,
    AutomationModule,
  ],
  controllers: [HealthController],
  // Authentication is on by default; routes opt out with @Public().
  providers: [{ provide: APP_GUARD, useClass: AuthGuard }],
})
export class AppModule {}
