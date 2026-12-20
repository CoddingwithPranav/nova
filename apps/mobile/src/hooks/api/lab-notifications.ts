import type { NotificationDetail, NotificationList } from '@homelab/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

/** What the lab told you — each published video, with its link and the channel's picture. */
export function useNotifications() {
  return useQuery({
    queryKey: ['notifications'],
    queryFn: async () => (await apiClient.get<NotificationList>(ENDPOINTS.notifications.list)).data,
    refetchInterval: 60_000,
  });
}

/** Seen: every unread one when no ids are given. */
export function useMarkNotificationsRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ids?: string[]) => (await apiClient.post<{ updated: number }>(ENDPOINTS.notifications.read, ids ? { ids } : {})).data,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });
}

/** One notification, opened: where it went, the link, when, and the post's details. Reading it marks it seen. */
export function useNotification(id: string | undefined) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ['notifications', id],
    enabled: Boolean(id),
    queryFn: async () => {
      const detail = (await apiClient.get<NotificationDetail>(ENDPOINTS.notifications.detail(id!))).data;
      void queryClient.invalidateQueries({ queryKey: ['notifications'], exact: true });
      return detail;
    },
  });
}
