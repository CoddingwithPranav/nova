import { Controller, Delete, Get, Param, Post, UnauthorizedException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { ApiKeysService } from './api-keys.service.js';
import { CurrentUser } from './current-user.decorator.js';
import type { AuthenticatedUser } from './auth.guard.js';

const createApiKeySchema = z.object({ name: z.string().min(1).max(80) });

@ApiTags('api-keys')
@Controller('api-keys')
export class ApiKeysController {
  constructor(private readonly apiKeys: ApiKeysService) {}

  @Get()
  list(@CurrentUser() user?: AuthenticatedUser) {
    return this.apiKeys.list(requireUser(user).id);
  }

  @Post()
  create(
    @ZodBody(createApiKeySchema) body: z.infer<typeof createApiKeySchema>,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.apiKeys.create(requireUser(user).id, body.name);
  }

  @Delete(':id')
  async revoke(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    await this.apiKeys.revoke(requireUser(user).id, id);
    return { revoked: true };
  }
}

function requireUser(user: AuthenticatedUser | undefined): AuthenticatedUser {
  if (!user) throw new UnauthorizedException();
  return user;
}
