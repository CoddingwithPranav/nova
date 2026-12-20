import {
  Query, Body, Controller, Delete, Get, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  bulkDeleteWorkflowsSchema,
  createWorkflowSchema,
  importWorkflowSchema,
  runWorkflowSchema,
  testNodeSchema,
  updateWorkflowSchema,
  workflowGraphSchema,
} from '@homelab/shared';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { WorkflowsService } from './workflows.service.js';

@ApiTags('workflows')
@Controller('workflows')
export class WorkflowsController {
  constructor(private readonly workflows: WorkflowsService) {}

  /** Saved automations; `?drafts=1` includes Nova's unsaved drafts. */
  @Get()
  list(@Query('drafts') drafts?: string) {
    return this.workflows.list({ drafts: drafts === '1' || drafts === 'true' });
  }

  @Post()
  create(
    @ZodBody(createWorkflowSchema) body: ReturnType<typeof createWorkflowSchema.parse>,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.workflows.create(body, user?.id);
  }

  /**
   * Declared before ':id' so "import" is not swallowed by the parameterised
   * route, the same way jobs/stream is.
   */
  @Post('import')
  import(
    @ZodBody(importWorkflowSchema) body: ReturnType<typeof importWorkflowSchema.parse>,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.workflows.import(body, user?.id);
  }

  /**
   * Checks a graph without saving it, so the editor can show problems as they
   * are made rather than only on save.
   */
  @Post('validate')
  validate(@ZodBody(workflowGraphSchema) body: ReturnType<typeof workflowGraphSchema.parse>) {
    return this.workflows.validate(body).then((problems) => ({
      valid: problems.length === 0,
      problems,
    }));
  }

  /**
   * Declared before ':id' for the same reason as `import`, and POST rather than
   * DELETE because a body on a DELETE is poorly supported by proxies and
   * fetch alike. Mirrors `POST /artifacts/bulk-delete`.
   */
  @Post('bulk-delete')
  removeMany(
    @ZodBody(bulkDeleteWorkflowsSchema) body: ReturnType<typeof bulkDeleteWorkflowsSchema.parse>,
  ) {
    return this.workflows.removeMany(body.ids);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.workflows.findOne(id);
  }

  @Put(':id')
  update(
    @Param('id') id: string,
    @ZodBody(updateWorkflowSchema) body: ReturnType<typeof updateWorkflowSchema.parse>,
  ) {
    return this.workflows.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.workflows.remove(id);
  }

  @Post(':id/duplicate')
  duplicate(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.workflows.duplicate(id, user?.id);
  }

  /**
   * What this node last produced, as a clickable tree.
   *
   * The editor's output picker reads this so a path can be chosen from a real
   * run rather than guessed from a schema — which is what made a value inside
   * an array unreachable.
   */
  @Get(':id/nodes/:nodeId/output-sample')
  outputSample(@Param('id') id: string, @Param('nodeId') nodeId: string) {
    return this.workflows.outputSample(id, nodeId);
  }

  /**
   * Runs one node, on its own, as an ordinary Job.
   *
   * Separate from `:id/run` on purpose. `run` executes a saved version of the
   * graph and records a WorkflowRun; this executes exactly the node in the
   * body — unsaved and unattached both fine — and records nothing but the Job
   * (ADR 0017). Ancestors are never executed; their last outputs are read.
   */
  @Post(':id/nodes/:nodeId/test')
  testNode(
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
    @ZodBody(testNodeSchema) body: ReturnType<typeof testNodeSchema.parse>,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.workflows.testNode(id, nodeId, body, user?.id);
  }

  /** Each publisher's account against its daily limit right now, and a warning for any that would be skipped. */
  @Get(':id/publishing-preview')
  publishingPreview(@Param('id') id: string) {
    return this.workflows.publishingPreview(id);
  }

  @Get(':id/export')
  exportOne(@Param('id') id: string) {
    return this.workflows.exportOne(id);
  }

  /**
   * Returns as soon as the run row exists. The work happens in the worker, so
   * a workflow that takes an hour still answers this request in milliseconds
   * (§11, §19).
   */
  @Post(':id/run')
  run(@Param('id') id: string, @Body() rawBody: unknown, @CurrentUser() user?: AuthenticatedUser) {
    // Parsed leniently: "run it" with no body is the common case from the UI.
    const body = runWorkflowSchema.parse(rawBody ?? {});
    return this.workflows.run(id, body, user?.id);
  }
}
