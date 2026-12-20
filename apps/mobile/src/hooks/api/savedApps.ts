import type { SavedAppDto } from '@homelab/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';
import { ensureApp } from '@/lib/apps/cache';

export const SAVED_APPS_KEY = ['apps', 'saved'] as const;

/**
 * The saved-app list. Small rows (no HTML), persisted with the query cache so
 * Home paints its Apps row on a cold start without waiting for the lab.
 */
export function useSavedApps() {
  return useQuery({
    queryKey: SAVED_APPS_KEY,
    queryFn: async () => (await apiClient.get<SavedAppDto[]>(ENDPOINTS.savedApps.list)).data,
    staleTime: 5 * 60_000,
    // While a fix is being made, often enough to switch to it when it lands.
    refetchInterval: (query) => (query.state.data?.some((app) => app.fixJobId) ? 5_000 : false),
  });
}

/** Saves an app and downloads it to the phone at once, so its first open is already offline. */
export function useSaveApp() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (artifactId: string) => {
      const saved = (await apiClient.post<SavedAppDto>(ENDPOINTS.savedApps.list, { artifactId })).data;
      void ensureApp(saved.artifactId).catch(() => undefined);
      return saved;
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: SAVED_APPS_KEY }),
  });
}

export function useRenameApp() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) => (await apiClient.patch<SavedAppDto>(ENDPOINTS.savedApps.one(id), { name })).data,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: SAVED_APPS_KEY }),
  });
}

export function useRemoveApp() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => void (await apiClient.delete(ENDPOINTS.savedApps.one(id))),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: SAVED_APPS_KEY }),
  });
}

/** "Fix a bug": the lab rebuilds the app as a Job; the list switches to it when it completes. */
export function useFixApp() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, problem }: { id: string; problem: string }) => (await apiClient.post<SavedAppDto>(ENDPOINTS.savedApps.fix(id), { problem })).data,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: SAVED_APPS_KEY }),
  });
}

export function useUndoFix() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => (await apiClient.post<SavedAppDto>(ENDPOINTS.savedApps.undo(id))).data,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: SAVED_APPS_KEY }),
  });
}

/** Orders the list by use. Fire-and-forget: an open never waits on it, and a failure costs nothing. */
export function markOpened(id: string): void {
  void apiClient.post(ENDPOINTS.savedApps.opened(id)).catch(() => undefined);
}
