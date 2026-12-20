import type { ArtifactDetail, ArtifactDto, ArtifactKind, ArtifactPage, BulkDeleteResult } from '@homelab/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

/** The Files page's routes (`artifacts.controller.ts`). */

export type FileSort = 'createdAt' | 'bytes' | 'filename';

export interface FileFilters {
  kind?: ArtifactKind;
  q?: string;
  bin: boolean;
  /** Only deliverables — what reached a review or a publisher. */
  final: boolean;
  sort: FileSort;
}

export function useFiles(filters: FileFilters) {
  return useInfiniteQuery({
    queryKey: ['artifacts', filters],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const params: Record<string, string | number | boolean> = {
        take: 48,
        sort: filters.sort,
        order: filters.sort === 'filename' ? 'asc' : 'desc',
      };
      if (filters.kind) params.kind = filters.kind;
      if (filters.q?.trim()) params.q = filters.q.trim();
      if (filters.bin) params.bin = true;
      if (filters.final) params.final = true;
      if (pageParam) params.cursor = pageParam;
      return (await apiClient.get<ArtifactPage>(ENDPOINTS.artifacts.list, { params })).data;
    },
    getNextPageParam: (last) => last.nextCursor ?? null,
  });
}

export function useFile(id: string | undefined) {
  return useQuery({
    queryKey: ['artifact', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<ArtifactDetail>(ENDPOINTS.artifacts.detail(id!))).data,
  });
}

function useInvalidateFiles() {
  const queryClient = useQueryClient();
  return (id?: string) => {
    void queryClient.invalidateQueries({ queryKey: ['artifacts'] });
    if (id) void queryClient.invalidateQueries({ queryKey: ['artifact', id] });
  };
}

export function useRenameFile() {
  const invalidate = useInvalidateFiles();
  return useMutation({
    mutationFn: async ({ id, filename }: { id: string; filename: string }) =>
      (await apiClient.patch(ENDPOINTS.artifacts.detail(id), { filename })).data,
    onSuccess: (_data, { id }) => invalidate(id),
  });
}

export function useDeleteFile() {
  const invalidate = useInvalidateFiles();
  return useMutation({
    mutationFn: async (id: string) => (await apiClient.delete<{ deleted: boolean }>(ENDPOINTS.artifacts.detail(id))).data,
    onSuccess: () => invalidate(),
  });
}

/**
 * Deletes several files at once (`POST /artifacts/bulk-delete`, 200 a call).
 * Answers how many went and the first reason one did not.
 */
export function useDeleteFiles() {
  const invalidate = useInvalidateFiles();
  return useMutation({
    mutationFn: async (ids: string[]) => {
      let deleted = 0;
      let failure: string | null = null;
      for (let start = 0; start < ids.length; start += 200) {
        const { data } = await apiClient.post<BulkDeleteResult>(ENDPOINTS.artifacts.bulkDelete, { ids: ids.slice(start, start + 200) });
        deleted += data?.deleted ?? 0;
        failure ??= data?.results?.find((result) => !result.deleted)?.error ?? null;
      }
      return { deleted, failed: ids.length - deleted, failure };
    },
    onSettled: () => invalidate(),
  });
}

/** Keep saves a file from the Bin's one-day clock (ADR 0027); un-keeping gives it back. */
export function useKeepFile() {
  const invalidate = useInvalidateFiles();
  return useMutation({
    mutationFn: async ({ id, kept }: { id: string; kept: boolean }) =>
      (await apiClient.post<{ updated: number }>(ENDPOINTS.artifacts.keep, { ids: [id], kept })).data,
    onSuccess: (_data, { id }) => invalidate(id),
  });
}

export interface UploadInput {
  uri: string;
  name: string;
  mimeType: string;
}

/**
 * Multipart `file`, as the dashboard sends it. React Native's FormData takes a
 * `{ uri, name, type }` object for a file on disk and streams it.
 */
export function useUploadFile() {
  const invalidate = useInvalidateFiles();
  return useMutation({
    mutationFn: async ({ input, onProgress }: { input: UploadInput; onProgress?: (fraction: number) => void }) => {
      const form = new FormData();
      form.append('file', { uri: input.uri, name: input.name, type: input.mimeType } as unknown as Blob);
      const { data } = await apiClient.post<ArtifactDto>(ENDPOINTS.artifacts.upload, form, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 0,
        onUploadProgress: (event) => {
          if (event.total) onProgress?.(event.loaded / event.total);
        },
      });
      return data;
    },
    onSuccess: () => invalidate(),
  });
}
