import { Controller, Get, Put, UnauthorizedException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { themeById } from '@homelab/shared';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { PrismaService } from '../prisma/prisma.service.js';

const preferencesSchema = z.object({
  /** A theme id, or null to follow the lab's theme again. */
  theme: z
    .string()
    .refine((id) => Boolean(themeById(id)), "Not one of the lab's themes")
    .nullable(),
});

/**
 * The signed-in person's own preferences. The theme was the lab's alone
 * (the `appearance` setting); now each account keeps its own, and the lab's
 * stays the default for anyone who has not chosen.
 */
@ApiTags('me')
@Controller('me')
export class MeController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('preferences')
  async get(@CurrentUser() user?: AuthenticatedUser) {
    const id = this.who(user);
    const row = await this.prisma.client.userPreference.findUnique({ where: { userId: id } });
    return { theme: row?.theme ?? null };
  }

  @Put('preferences')
  async put(@ZodBody(preferencesSchema) body: z.infer<typeof preferencesSchema>, @CurrentUser() user?: AuthenticatedUser) {
    const id = this.who(user);
    const row = await this.prisma.client.userPreference.upsert({ where: { userId: id }, create: { userId: id, theme: body.theme }, update: { theme: body.theme } });
    return { theme: row.theme };
  }

  private who(user: AuthenticatedUser | undefined): string {
    if (!user || user.via === 'internal') throw new UnauthorizedException();
    return user.id;
  }
}
