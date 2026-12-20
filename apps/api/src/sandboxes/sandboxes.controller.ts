import { BadRequestException, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { SandboxesService } from './sandboxes.service.js';

const idParam = {
  parse(id: string): string {
    if (!/^[a-z0-9]{8,32}$/.test(id)) throw new BadRequestException('Not a sandbox or sign-in id.');
    return id;
  },
};
const touchSchema = z.object({ hours: z.number().min(1).max(168) });
const importSchema = z.object({ authJson: z.string().min(20).max(50_000), credentialId: z.string().optional() });

/** The Coding agents page (docs/coding-agents.md). */
@ApiTags('coding-agents')
@Controller('coding-agents')
export class SandboxesController {
  constructor(private readonly sandboxes: SandboxesService) {}

  @Get('status')
  status() {
    return this.sandboxes.status();
  }

  @Get('sandboxes')
  list() {
    return this.sandboxes.list();
  }

  @Get('sandboxes/:id/files')
  files(@Param('id') id: string) {
    return this.sandboxes.files(idParam.parse(id));
  }

  @Post('sandboxes/:id/touch')
  touch(@Param('id') id: string, @ZodBody(touchSchema) body: z.infer<typeof touchSchema>) {
    return this.sandboxes.touch(idParam.parse(id), body.hours);
  }

  @Delete('sandboxes/:id')
  remove(@Param('id') id: string) {
    return this.sandboxes.remove(idParam.parse(id));
  }

  @Post('codex/login')
  startLogin() {
    return this.sandboxes.startCodexLogin();
  }

  @Get('codex/login/:id')
  loginStatus(@Param('id') id: string, @Query('credentialId') credentialId?: string) {
    return this.sandboxes.codexLoginStatus(idParam.parse(id), credentialId || undefined);
  }

  @Delete('codex/login/:id')
  endLogin(@Param('id') id: string) {
    return this.sandboxes.endCodexLogin(idParam.parse(id));
  }

  @Post('codex/import')
  importAuth(@ZodBody(importSchema) body: z.infer<typeof importSchema>) {
    return this.sandboxes.importCodex(body.authJson, body.credentialId);
  }
}

