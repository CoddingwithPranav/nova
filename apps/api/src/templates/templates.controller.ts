import { Controller, Get, NotFoundException, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { TEMPLATES, template } from '@homelab/templates';
import { WorkflowsService } from '../workflows/workflows.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.guard.js';

/**
 * The template gallery.
 *
 * Installing goes through the same import path an exported workflow takes, so
 * a template is not a special kind of workflow — it is an ordinary one that
 * happened to ship with the lab, and can be edited, exported and re-imported
 * like any other.
 */
@ApiTags('templates')
@Controller('templates')
export class TemplatesController {
  constructor(private readonly workflows: WorkflowsService) {}

  @Get()
  list() {
    // Without the graphs: the gallery shows names and requirements, and five
    // full graphs is a lot of payload for a page that renders none of them.
    return TEMPLATES.map(({ graph: _graph, ...summary }) => summary);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    const found = template(id);
    if (!found) throw new NotFoundException(`No template "${id}"`);
    return found;
  }

  @Post(':id/install')
  async install(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    const found = template(id);
    if (!found) throw new NotFoundException(`No template "${id}"`);

    const workflow = await this.workflows.import(
      {
        name: found.name,
        description: found.description,
        graph: found.graph,
      },
      user?.id,
    );

    return { workflow, afterInstall: found.afterInstall };
  }
}
