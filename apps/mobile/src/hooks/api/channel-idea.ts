import type { ChannelProfile, ChannelProfileSuggestion, IdeaNiche, ImportReelResult, JobDto, SocialPlatform } from '@homelab/shared';
import { isTerminalStatus } from '@homelab/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

/**
 * A channel's idea and profile, changed from the phone (docs/ideas-studio.md,
 * Change a channel's idea; docs/channels.md, Editing a channel).
 */

/** The topic that posts to this channel — its idea, its earlier ideas — or null. */
export function useChannelTopic(credentialId: string | undefined) {
  return useQuery({
    queryKey: ['ideas', 'by-channel', credentialId],
    enabled: Boolean(credentialId),
    queryFn: async () => (await apiClient.get<{ topic: IdeaNiche | null }>(ENDPOINTS.ideas.topicForChannel(credentialId!))).data.topic,
  });
}

/** Imports a reel to replace a topic's idea: a run to poll, then a review to approve. */
export function useReimagineTopic() {
  return useMutation({
    mutationFn: async ({ key, url }: { key: string; url: string }) =>
      (await apiClient.post<ImportReelResult>(ENDPOINTS.ideas.reimagine(key), { url })).data,
  });
}

export function useSuggestProfile() {
  return useMutation({
    mutationFn: async (credentialId: string) => (await apiClient.post<ChannelProfileSuggestion>(ENDPOINTS.social.suggestProfile(credentialId))).data,
  });
}

export function useApplyProfile() {
  return useMutation({
    mutationFn: async ({ credentialId, profile }: { credentialId: string; profile: ChannelProfile }) =>
      (await apiClient.post<{ jobId: string; platform: SocialPlatform }>(ENDPOINTS.social.profile(credentialId), profile)).data,
  });
}

export function useProfileSettled() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ credentialId, jobId }: { credentialId: string; jobId: string }) =>
      (await apiClient.post<{ name: string | null }>(ENDPOINTS.social.profileSettled(credentialId), { jobId })).data,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['social'] }),
  });
}

/** One job, polled until it settles. */
export function useWatchedJob(id: string | null) {
  return useQuery({
    queryKey: ['jobs', 'detail', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<JobDto>(ENDPOINTS.jobs.detail(id!))).data,
    refetchInterval: (query) => (query.state.data && isTerminalStatus(query.state.data.status) ? false : 4_000),
  });
}
