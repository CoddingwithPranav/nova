import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { CredentialsModule } from '../credentials/credentials.module.js';
import { McpController } from './mcp.controller.js';
import { McpService } from './mcp.service.js';

/** MCP servers Nova calls tools on (docs/adr/0039). */
@Module({
  imports: [PrismaModule, CredentialsModule],
  controllers: [McpController],
  providers: [McpService],
  exports: [McpService],
})
export class McpModule {}
