import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { toolRegistry } from '@homelab/tool-registry';
import { resolveToolManifest } from '@homelab/tool-sdk';
import type { ToolDto, ToolHealth } from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { EventsService } from '../events/events.service.js';
import { workflowsUsingTool, type GraphUsage } from '../common/graph-usage.js';

@Injectable()
export class ToolsService {
  private readonly logger = new Logger(ToolsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsService,
  ) {}

  /**
   * Ensures every code-registered tool has an operational row. Behaviour lives
   * in the registry; the row only carries the enabled flag and last health
   * result, so a newly added tool appears without a manual migration.
   */
  async syncRegistry(): Promise<void> {
    for (const tool of toolRegistry.list()) {
      await this.prisma.client.tool.upsert({
        where: { id: tool.id },
        create: { id: tool.id },
        update: {},
      });
    }
    this.logger.log(`Registry synced: ${toolRegistry.ids().join(', ') || '(none)'}`);

    // Rows for tools that are no longer registered are reported, not deleted.
    // `list()` reads the registry rather than this table, so an orphan is
    // invisible to the dashboard and harmless — but it is also the trace of a
    // tool that was removed while workflows may still reference it, and that
    // is worth saying out loud exactly once per boot rather than discovering
    // when a saved graph fails to validate.
    const registered = new Set(toolRegistry.ids());
    const orphans = (await this.prisma.client.tool.findMany({ select: { id: true } }))
      .map((row) => row.id)
      .filter((id) => !registered.has(id));

    if (orphans.length > 0) {
      this.logger.warn(
        `${orphans.length} tool row(s) no longer registered: ${orphans.join(', ')}. ` +
          'Any saved workflow still using one will fail validation.',
      );
    }
  }

  async list(): Promise<ToolDto[]> {
    const rows = await this.prisma.client.tool.findMany();
    const byId = new Map(rows.map((row) => [row.id, row]));

    // The manifest, not the raw definition: defaults for resources, timeout,
    // retry and node presentation are applied in exactly one place, and this
    // response is the single discovery surface for the dashboard, the workflow
    // editor and any future orchestrator (docs/tool-manifest.md).
    return toolRegistry.list().map((tool) => {
      const manifest = resolveToolManifest(tool);
      const row = byId.get(tool.id);

      return {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        category: manifest.category,
        enabled: row?.enabled ?? true,
        inputSchema: manifest.inputSchema,
        outputSchema: manifest.outputSchema,
        resources: manifest.resources,
        timeoutMs: manifest.timeoutMs,
        retry: manifest.retry,
        idempotent: manifest.idempotent,
        node: manifest.node,
        trigger: manifest.trigger,
        approval: manifest.approval,
        social: manifest.social,
        health: row?.healthCheckedAt
          ? {
              status: row.healthStatus,
              message: row.healthMessage ?? undefined,
              checkedAt: row.healthCheckedAt.toISOString(),
            }
          : null,
      };
    });
  }

  async findOne(id: string): Promise<ToolDto> {
    const tool = (await this.list()).find((candidate) => candidate.id === id);
    if (!tool) throw new NotFoundException(`Unknown tool: ${id}`);
    return tool;
  }

  /** Which saved automations run this tool, and at which nodes. */
  async usages(id: string): Promise<GraphUsage[]> {
    if (!toolRegistry.has(id)) throw new NotFoundException(`Unknown tool: ${id}`);
    return workflowsUsingTool(this.prisma.client, id);
  }

  /**
   * Disabling is refused while an automation still runs the tool.
   *
   * A disabled tool fails `validateGraph`, so switching one off under a saved
   * workflow turns every node using it red and the next run of that workflow
   * fails validation — at a moment unconnected to the click that caused it.
   * Refusing, and naming the workflows and the nodes, makes the operator's
   * next step obvious. Re-*enabling* is never refused: it can only ever repair
   * a graph.
   *
   * This is the structural switch. Turning a platform or one channel off for
   * the day is `platforms` in Settings, which leaves every saved graph valid
   * and skips the publisher at admission instead.
   */
  async setEnabled(id: string, enabled: boolean): Promise<ToolDto> {
    if (!toolRegistry.has(id)) throw new NotFoundException(`Unknown tool: ${id}`);

    if (!enabled) {
      const usedBy = await this.usages(id);
      if (usedBy.length > 0) {
        const nodes = usedBy.reduce((total, usage) => total + usage.nodeIds.length, 0);
        // The names are in the message, not only in `usedBy`, so the toast the
        // operator actually reads says where to go without opening anything.
        const named = usedBy.slice(0, 3).map((usage) => usage.name);
        const rest = usedBy.length - named.length;
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message:
            `"${id}" is used by ${usedBy.length} automation(s), at ${nodes} node(s): ` +
            `${named.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}. ` +
            'Remove it from them first, then disable it.',
          usedBy,
        });
      }
    }

    await this.prisma.client.tool.update({ where: { id }, data: { enabled } });
    return this.findOne(id);
  }

  /**
   * Probes every tool and records the result. Also runs on a 60s interval.
   *
   * A change in status is announced rather than merely stored, so a tool going
   * unreachable reaches the dashboard immediately instead of on the next poll.
   * Probes run in parallel: one tool with a slow timeout must not delay the
   * health of the rest (§22).
   */
  @Interval(60_000)
  async refreshHealth(): Promise<void> {
    const rows = await this.prisma.client.tool.findMany();
    const previous = new Map(rows.map((row) => [row.id, row.healthStatus]));

    await Promise.all(
      toolRegistry.list().map(async (tool) => {
        const health = await this.probe(tool.id);

        await this.prisma.client.tool
          .update({
            where: { id: tool.id },
            data: {
              healthStatus: health.status,
              healthMessage: health.message ?? null,
              healthCheckedAt: new Date(health.checkedAt),
            },
          })
          .catch(() => undefined);

        if (previous.get(tool.id) !== health.status) {
          this.events.emit({
            type: 'tool.health',
            toolId: tool.id,
            status: health.status,
            message: health.message ?? null,
          });
        }
      }),
    );
  }

  private async probe(id: string): Promise<ToolHealth> {
    const tool = toolRegistry.require(id);
    try {
      return await tool.healthCheck();
    } catch (error) {
      return {
        status: 'UNAVAILABLE',
        message: error instanceof Error ? error.message : String(error),
        checkedAt: new Date().toISOString(),
      };
    }
  }
}
