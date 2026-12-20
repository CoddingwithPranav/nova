import { Controller, Get, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  channelUrl,
  markNotificationsReadSchema,
  SOCIAL_PLATFORMS,
  type MarkNotificationsRead,
  type NotificationDetail,
  type NotificationList,
  type SocialPlatform,
} from '@homelab/shared';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * What the lab told the operator (`Notification` rows the worker writes — a
 * published video, with its link and the channel's picture). Read by the
 * dashboard's and the phone's Notifications screens.
 */
@ApiTags('notifications')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(@Query('limit') limit?: string): Promise<NotificationList> {
    const take = Math.min(Math.max(Number(limit) || 100, 1), 300);
    const [rows, unread] = await Promise.all([
      this.prisma.client.notification.findMany({ orderBy: { createdAt: 'desc' }, take }),
      this.prisma.client.notification.count({ where: { readAt: null } }),
    ]);
    return {
      notifications: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        title: row.title,
        body: row.body,
        url: row.url,
        imageUrl: row.imageUrl,
        platform: row.platform,
        readAt: row.readAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
      })),
      unread,
    };
  }

  /**
   * One notification, opened: where it was posted, the link, when, the post's
   * own details and numbers, the channel, and the automation that made it.
   * Opening it marks it seen.
   */
  @Get(':id')
  async detail(@Param('id') id: string): Promise<NotificationDetail> {
    const row = await this.prisma.client.notification.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`No notification ${id}`);
    if (!row.readAt) await this.prisma.client.notification.update({ where: { id }, data: { readAt: new Date() } });

    const post = row.postId
      ? await this.prisma.client.publishedPost.findUnique({
          where: { id: row.postId },
          include: { workflowRun: { select: { id: true, workflow: { select: { id: true, name: true } } } } },
        })
      : null;
    const credentialId = row.credentialId ?? post?.credentialId ?? null;
    const credential = credentialId
      ? await this.prisma.client.credential.findUnique({ where: { id: credentialId }, select: { id: true, name: true, metadata: true } })
      : null;
    const metadata = (credential?.metadata ?? {}) as Record<string, string | undefined>;
    const platform = (post?.platform ?? row.platform ?? '') as string;
    const latest = (post?.latest ?? {}) as Record<string, number | null | undefined>;
    const number = (key: string) => (typeof latest[key] === 'number' ? (latest[key] as number) : null);

    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      body: row.body,
      url: row.url,
      imageUrl: row.imageUrl,
      platform: row.platform,
      readAt: (row.readAt ?? new Date()).toISOString(),
      createdAt: row.createdAt.toISOString(),
      post: post
        ? {
            id: post.id,
            platform: post.platform,
            kind: post.kind,
            title: post.title,
            caption: post.caption,
            url: post.url,
            externalId: post.externalId,
            publishedAt: post.publishedAt.toISOString(),
            status: post.status,
            statusNote: post.statusNote,
            views: number('views'),
            likes: number('likes'),
            comments: number('comments'),
            lastStatsAt: post.lastStatsAt?.toISOString() ?? null,
          }
        : null,
      channel: credential
        ? {
            credentialId: credential.id,
            name: metadata['accountName'] ?? metadata['channelTitle'] ?? metadata['pageName'] ?? credential.name.replace(/^(YouTube|Facebook) · /, ''),
            handle: metadata['accountHandle'] ?? null,
            avatarUrl: metadata['accountAvatarUrl'] ?? row.imageUrl ?? null,
            url: (SOCIAL_PLATFORMS as readonly string[]).includes(platform) ? channelUrl(platform as SocialPlatform, metadata) : null,
          }
        : null,
      automation: post?.workflowRun?.workflow
        ? { workflowId: post.workflowRun.workflow.id, workflowName: post.workflowRun.workflow.name, runId: post.workflowRun.id }
        : null,
    };
  }

  /** Seen: the ones named, or every unread one. */
  @Post('read')
  async read(@ZodBody(markNotificationsReadSchema) body: MarkNotificationsRead): Promise<{ updated: number }> {
    const { count } = await this.prisma.client.notification.updateMany({
      where: { readAt: null, ...(body.ids ? { id: { in: body.ids } } : {}) },
      data: { readAt: new Date() },
    });
    return { updated: count };
  }
}
