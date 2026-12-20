import type { BulkDeleteResult, WorkflowRunDto, WorkflowRunStatus } from '@homelab/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

/** `GET /runs`: a page of runs and where the next one starts. */
interface RunPage {
  runs: WorkflowRunDto[];
  nextCursor: string | null;
}

const PAGE = 20;
const MOVING: ReadonlySet<WorkflowRunStatus> = new Set(['QUEUED', 'RUNNING']);

/** Every workflow run, newest first, a page at a time — `status` narrows it. */
export function useRuns(status: WorkflowRunStatus | null) {
  return useInfiniteQuery({
    queryKey: ['runs', 'list', status],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const params: Record<string, string | number> = { take: PAGE };
      if (status) params.status = status;
      if (pageParam) params.cursor = pageParam;
      return (await apiClient.get<RunPage>(ENDPOINTS.runs.list, { params })).data;
    },
    getNextPageParam: (last) => last.nextCursor ?? null,
    // Often while something is moving, so a retried run is seen to start.
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) => page.runs.some((run) => MOVING.has(run.status))) ? 15_000 : 60_000,
  });
}

/** How many runs are in each status — the filter chips and the Home card. */
export function useRunStats() {
  return useQuery({
    queryKey: ['runs', 'stats'],
    queryFn: async () => (await apiClient.get<Record<WorkflowRunStatus, number>>(ENDPOINTS.runs.stats)).data,
    refetchInterval: 30_000,
  });
}

/** One run with every node, for the detail sheet. */
export function useRun(id: string | null) {
  return useQuery({
    queryKey: ['runs', 'detail', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<WorkflowRunDto>(ENDPOINTS.runs.detail(id!))).data,
  });
}

/** The dashboard's *Retry failed nodes*: completed outputs are kept (ADR 0022). */
export function useRetryFailed() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => (await apiClient.post<WorkflowRunDto>(ENDPOINTS.runs.retryFailed(id))).data,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['runs'] }),
  });
}

/**
 * Deletes finished runs from history (`POST /runs/bulk-delete`). A run still
 * moving is refused by the API — cancel it first — and its files are kept.
 */
export function useDeleteRuns() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ids: string[]) => {
      const result = (await apiClient.post<BulkDeleteResult>(ENDPOINTS.runs.bulkDelete, { ids })).data;
      if (result.failed && !result.deleted) throw new Error(result.results.find((entry) => entry.error)?.error ?? 'Not deleted');
      return result;
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['runs'] }),
  });
}
