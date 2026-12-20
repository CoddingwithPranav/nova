'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

export const SAVED_APPS_KEY = ['apps', 'saved'] as const;

/** The saved-app list — small rows, shared by the prompt, the page and the player. */
export function useSavedApps() {
  return useQuery({
    queryKey: SAVED_APPS_KEY,
    queryFn: api.savedApps.list,
    staleTime: 60_000,
    // While a fix is being made, often enough to switch to it when it lands.
    refetchInterval: (query) => (query.state.data?.some((app) => app.fixJobId) ? 5_000 : false),
  });
}

/** An app's HTML: immutable bytes, so read once and kept for the session. */
export function appHtmlQuery(artifactId: string) {
  return { queryKey: ['apps', 'html', artifactId], queryFn: () => api.savedApps.html(artifactId), staleTime: Infinity, gcTime: 30 * 60_000 };
}

/** Starts reading an app's HTML before it is opened — on a card's hover or focus. */
export function usePrefetchApp() {
  const queryClient = useQueryClient();
  return (artifactId: string) => void queryClient.prefetchQuery(appHtmlQuery(artifactId));
}
