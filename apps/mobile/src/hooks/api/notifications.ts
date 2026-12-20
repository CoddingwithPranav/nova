import { topicKey, wantsReview, type ReviewPrefs, type ReviewTopic } from '@homelab/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';
import { usePushStore } from '@/lib/push';

/** The topics this phone can choose to be told about (docs/mobile.md, Push). */
export function useReviewTopics() {
  return useQuery({
    queryKey: ['review-topics'],
    queryFn: async () => (await apiClient.get<ReviewTopic[]>(ENDPOINTS.approvals.topics)).data,
    staleTime: 60_000,
  });
}

/** Which reviews ring this phone — null until it has registered for push. */
export function useReviewPrefs() {
  const token = usePushStore((s) => s.token);
  return useQuery({
    queryKey: ['review-prefs', token],
    enabled: Boolean(token),
    queryFn: async () => (await apiClient.get<ReviewPrefs>(ENDPOINTS.devices.reviewTopics(token!))).data,
  });
}

/**
 * Saves this phone's review choices, shown at once and put back if the lab
 * refuses. Every change sends the whole set: two quick taps must not race
 * into a list with one of them missing.
 */
export function useSetReviewPrefs() {
  const token = usePushStore((s) => s.token);
  const queryClient = useQueryClient();
  const key = ['review-prefs', token];
  return useMutation({
    mutationFn: async (prefs: ReviewPrefs) => (await apiClient.put<ReviewPrefs>(ENDPOINTS.devices.reviewTopics(token!), prefs)).data,
    onMutate: async (prefs) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<ReviewPrefs>(key);
      queryClient.setQueryData(key, prefs);
      return { previous };
    },
    onError: (_error, _prefs, context) => {
      if (context?.previous) queryClient.setQueryData(key, context.previous);
    },
    onSuccess: (saved) => queryClient.setQueryData(key, saved),
  });
}

/** The prefs with one topic ticked or unticked. */
export function withTopic(prefs: ReviewPrefs, label: string, on: boolean): ReviewPrefs {
  const key = topicKey(label);
  const rest = prefs.reviewTopics.filter((topic) => topicKey(topic) !== key);
  return { ...prefs, reviewTopics: on ? [...rest, key] : rest };
}

/** Whether a review under `topic` (null: none) rings this phone. */
export function ringsFor(prefs: ReviewPrefs | undefined, topic: string | null): boolean {
  return prefs ? wantsReview(prefs, topic) : false;
}
