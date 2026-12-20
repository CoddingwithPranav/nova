import { Controller, Delete, Get, NotFoundException, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { normaliseReviewPrefs, reviewPrefsSchema, type ReviewPrefs } from '@homelab/shared';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { PrismaService } from '../prisma/prisma.service.js';

const registerDeviceSchema = z.object({
  /** Expo's push token, `ExponentPushToken[…]`. */
  token: z.string().regex(/^Expo(nent)?PushToken\[[^\]]+\]$/),
  platform: z.enum(['android', 'ios']),
});

const REVIEW_PREFS = { reviewsEnabled: true, reviewTopics: true, reviewUncategorised: true, accountAlerts: true } as const;

/**
 * The phones that want push notifications (docs/mobile.md). The app registers
 * its Expo token on sign-in and every launch; the worker sends through Expo's
 * push service and deletes a token Expo says is gone.
 */
@ApiTags('devices')
@Controller('devices')
export class DevicesController {
  constructor(private readonly prisma: PrismaService) {}

  @Post()
  async register(@ZodBody(registerDeviceSchema) body: z.infer<typeof registerDeviceSchema>, @CurrentUser() user?: AuthenticatedUser) {
    if (!user) return { registered: false };
    await this.prisma.client.device.upsert({
      where: { token: body.token },
      create: { token: body.token, platform: body.platform, userId: user.id },
      update: { userId: user.id, platform: body.platform, lastSeenAt: new Date() },
    });
    return { registered: true };
  }

  /** Which reviews ring this phone, and whether account alerts do (docs/mobile.md, Push). Per phone. */
  @Get(':token/review-topics')
  async reviewTopics(@Param('token') token: string, @CurrentUser() user?: AuthenticatedUser): Promise<ReviewPrefs> {
    const device = user
      ? await this.prisma.client.device.findFirst({ where: { token, userId: user.id }, select: REVIEW_PREFS })
      : null;
    if (!device) throw new NotFoundException('This phone is not registered for notifications');
    return device;
  }

  /** Replaces this phone's review choices. Opt-in: a topic not listed is silent. */
  @Put(':token/review-topics')
  async setReviewTopics(
    @Param('token') token: string,
    @ZodBody(reviewPrefsSchema) body: ReviewPrefs,
    @CurrentUser() user?: AuthenticatedUser,
  ): Promise<ReviewPrefs> {
    const prefs = normaliseReviewPrefs(body);
    // Only the signed-in user's own phone — a token is not proof of ownership.
    const { count } = user
      ? await this.prisma.client.device.updateMany({ where: { token, userId: user.id }, data: prefs })
      : { count: 0 };
    if (count === 0) throw new NotFoundException('This phone is not registered for notifications');
    return prefs;
  }

  /** Sign-out: this phone stops ringing. */
  @Delete(':token')
  async remove(@Param('token') token: string, @CurrentUser() user?: AuthenticatedUser) {
    if (!user) return { removed: 0 };
    // Only the signed-in user's own phone — a token is not proof of ownership.
    const { count } = await this.prisma.client.device.deleteMany({ where: { token, userId: user.id } });
    return { removed: count };
  }
}
