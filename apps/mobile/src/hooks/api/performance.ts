import type {
  ChannelDetail,
  ChannelPerformance,
  GrowthReport,
  PerformanceOverview,
  PostDetail,
  PostDto,
  SocialPlatform,
} from '@homelab/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

/** The dashboard's Performance page, over the same routes (`social.controller.ts`). */

export const PERIODS = [7, 28, 90, 365] as const;
export type Period = (typeof PERIODS)[number];
export type PostSort = 'recent' | 'views' | 'likes' | 'comments' | 'engagement';

export function useOverview(days: Period) {
  return useQuery({
    queryKey: ['social', 'overview', days],
    queryFn: async () => (await apiClient.get<PerformanceOverview>(ENDPOINTS.social.overview, { params: { days } })).data,
  });
}

export function useChannels(days: Period) {
  return useQuery({
    queryKey: ['social', 'channels', days],
    queryFn: async () => {
      const { data } = await apiClient.get<ChannelPerformance[]>(ENDPOINTS.social.channels, { params: { days } });
      return Array.isArray(data) ? data : [];
    },
  });
}

/** One channel's own screen: identity, latest analytics, day-by-day series, best and newest posts. */
export function useChannelDetail(id: string | undefined, days: Period = 28) {
  return useQuery({
    queryKey: ['social', 'channel', id, days],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<ChannelDetail>(ENDPOINTS.social.channel(id!), { params: { days } })).data,
  });
}

export function usePosts(filters: { platform?: SocialPlatform; sort: PostSort }) {
  return useQuery({
    queryKey: ['social', 'posts', filters],
    queryFn: async () => {
      const params = { sort: filters.sort, limit: 60, ...(filters.platform ? { platform: filters.platform } : {}) };
      const { data } = await apiClient.get<PostDto[]>(ENDPOINTS.social.posts, { params });
      return Array.isArray(data) ? data : [];
    },
  });
}

export function usePost(id: string | undefined) {
  return useQuery({
    queryKey: ['social', 'post', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<PostDetail>(ENDPOINTS.social.post(id!))).data,
  });
}

export function useGrowth() {
  return useQuery({
    queryKey: ['social', 'growth'],
    refetchInterval: 60_000,
    queryFn: async () => (await apiClient.get<GrowthReport>(ENDPOINTS.social.growth)).data,
  });
}

/** Read every platform's numbers now rather than waiting for the schedule. */
export function useRefreshStats() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => (await apiClient.post<{ posts: number }>(ENDPOINTS.social.refresh)).data,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['social'] }),
  });
}

/** `platform` deletes it from the account; `lab` hides it from the lab's history. */
export function useDeletePost() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, scope }: { id: string; scope: 'platform' | 'lab' }) =>
      (await apiClient.post(ENDPOINTS.social.deletePost(id), { scope })).data,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['social'] }),
  });
}
