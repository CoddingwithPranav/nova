import { Logger, Module, type OnModuleInit } from '@nestjs/common';
import { ToolsController } from './tools.controller.js';
import { ToolsService } from './tools.service.js';

@Module({
  controllers: [ToolsController],
  providers: [ToolsService],
  exports: [ToolsService],
})
export class ToolsModule implements OnModuleInit {
  private readonly logger = new Logger(ToolsModule.name);

  constructor(private readonly tools: ToolsService) {}

  /**
   * Neither of these may prevent the API from starting.
   *
   * The registry sync is retried rather than fatal: a transient pool timeout
   * while Postgres is still accepting its first connections would otherwise
   * take the whole API down. Health probes reach external services, so they
   * run in the background — a tool being unreachable is a status to display,
   * not a boot failure.
   */
  async onModuleInit(): Promise<void> {
    await this.syncWithRetry();

    void this.tools.refreshHealth().catch((error: unknown) => {
      this.logger.warn(`Initial health refresh failed: ${describe(error)}`);
    });
  }

  private async syncWithRetry(attempts = 3): Promise<void> {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await this.tools.syncRegistry();
        return;
      } catch (error) {
        const last = attempt === attempts;
        this.logger[last ? 'error' : 'warn'](
          `Tool registry sync failed (attempt ${attempt}/${attempts}): ${describe(error)}`,
        );
        if (last) return;
        await new Promise((resolve) => setTimeout(resolve, attempt * 500));
      }
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
