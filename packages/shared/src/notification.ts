import { z } from 'zod';

/**
 * Something the lab told the operator — today, a video it published, with the
 * link, the post's name and the channel's picture (operator, 2026-10-18).
 * Listed by the dashboard's and the phone's Notifications screens.
 */
export const notificationDtoSchema = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  url: z.string().nullable(),
  imageUrl: z.string().nullable(),
  platform: z.string().nullable(),
  readAt: z.string().nullable(),
  createdAt: z.string(),
});
export type NotificationDto = z.infer<typeof notificationDtoSchema>;

export const notificationListSchema = z.object({
  notifications: z.array(notificationDtoSchema),
  unread: z.number().int(),
});
export type NotificationList = z.infer<typeof notificationListSchema>;

/** `POST /notifications/read` — the ones seen, or every unread one when `ids` is absent. */
export const markNotificationsReadSchema = z.object({ ids: z.array(z.string().min(1)).max(500).optional() });
export type MarkNotificationsRead = z.infer<typeof markNotificationsReadSchema>;

/**
 * One notification opened on the phone: where it was posted, the link, when,
 * and the post's details (operator, 2026-10-19). `post`, `channel` and
 * `automation` are null when the row they came from is gone - a deleted
 * credential or a cleared run never makes the notice unreadable.
 */
export const notificationDetailSchema = notificationDtoSchema.extend({
  post: z
    .object({
      id: z.string(),
      platform: z.string(),
      kind: z.string(),
      title: z.string(),
      caption: z.string(),
      url: z.string().nullable(),
      externalId: z.string(),
      publishedAt: z.string(),
      status: z.string(),
      statusNote: z.string(),
      views: z.number().nullable(),
      likes: z.number().nullable(),
      comments: z.number().nullable(),
      lastStatsAt: z.string().nullable(),
    })
    .nullable(),
  channel: z
    .object({
      credentialId: z.string(),
      name: z.string(),
      handle: z.string().nullable(),
      avatarUrl: z.string().nullable(),
      url: z.string().nullable(),
    })
    .nullable(),
  automation: z
    .object({
      workflowId: z.string(),
      workflowName: z.string(),
      runId: z.string(),
    })
    .nullable(),
});
export type NotificationDetail = z.infer<typeof notificationDetailSchema>;
