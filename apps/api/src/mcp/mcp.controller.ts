import { Controller, Delete, Get, Inject, Param, Patch, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { createMcpServerSchema, updateMcpServerSchema, type CreateMcpServer, type UpdateMcpServer } from '@homelab/shared';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { CONFIG, type AppConfig } from '../config.js';
import { McpService } from './mcp.service.js';

/**
 * MCP servers for Nova (docs/adr/0039).
 *
 * Operator routes like every other: the global AuthGuard applies, the
 * callback included — it is a browser navigation from the popup the panel
 * opened, carrying the session cookie, exactly as the credentials callback is.
 */
@ApiTags('mcp')
@Controller('mcp')
export class McpController {
  constructor(
    private readonly mcp: McpService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Where the server's authorization server sends the operator back.
   *
   * Declared before `servers/:id` for the same reason the credentials one is.
   * It redirects to a dashboard page that tells the panel in the opener and
   * closes the popup — a JSON body would be a dead end for someone who was
   * just clicking through a consent screen.
   */
  @Get('oauth/callback')
  async callback(@Req() request: Request, @Res() response: Response): Promise<void> {
    const back = new URL('/mcp/callback', this.config.CORS_ORIGIN);
    const params = new URL(request.originalUrl, 'http://callback').searchParams;
    try {
      const { id, outcome } = await this.mcp.completeAuthorization(params);
      back.searchParams.set('server', id);
      back.searchParams.set('status', outcome.kind);
      if (outcome.kind === 'error') back.searchParams.set('message', outcome.message);
    } catch (error) {
      back.searchParams.set('status', 'error');
      back.searchParams.set('message', error instanceof Error ? error.message : 'Could not finish signing in.');
    }
    response.redirect(back.toString());
  }

  @Get('oauth/redirect-uri')
  redirectUri() {
    return { redirectUri: this.mcp.redirectUri() };
  }

  @Get('servers')
  async list() {
    return { data: await this.mcp.list() };
  }

  /** Adds and connects at once, so the answer says whether it worked. */
  @Post('servers')
  create(@ZodBody(createMcpServerSchema) body: CreateMcpServer) {
    return this.mcp.create(body);
  }

  @Patch('servers/:id')
  update(@Param('id') id: string, @ZodBody(updateMcpServerSchema) body: UpdateMcpServer) {
    return this.mcp.update(id, body);
  }

  @Delete('servers/:id')
  remove(@Param('id') id: string) {
    return this.mcp.remove(id);
  }

  /** Reconnects and re-reads the tool list — the panel's Test and Refresh. */
  @Post('servers/:id/refresh')
  refresh(@Param('id') id: string) {
    return this.mcp.refresh(id);
  }

  @Post('servers/:id/authorize')
  authorize(@Param('id') id: string) {
    return this.mcp.authorize(id);
  }
}
