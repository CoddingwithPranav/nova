import { isPhoneTool, isTerminalStatus, type CredentialDto, type JobDto, type ToolDto } from '@homelab/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

/**
 * The Tools tab's data. Everything is derived from `GET /tools` — the same
 * manifests the Automation palette reads — so a tool registered in the lab
 * reaches the phone with no change here (CLAUDE.md: nodes are derived).
 */

/** Every tool the phone offers: enabled, and not a publisher or a workflow-only node. */
export function useTools() {
  return useQuery({
    queryKey: ['tools', 'list'],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data } = await apiClient.get<ToolDto[]>(ENDPOINTS.tools.list);
      return (Array.isArray(data) ? data : []).filter((tool) => tool.enabled && isPhoneTool(tool));
    },
  });
}

export function useTool(id: string | undefined) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ['tools', 'detail', id],
    enabled: Boolean(id),
    // The list already holds the manifest; the detail read only refreshes health.
    initialData: () => queryClient.getQueryData<ToolDto[]>(['tools', 'list'])?.find((tool) => tool.id === id),
    queryFn: async () => (await apiClient.get<ToolDto>(ENDPOINTS.tools.detail(id!))).data,
  });
}

/** This tool's recent jobs, newest first. */
export function useToolJobs(toolId: string | undefined) {
  return useQuery({
    queryKey: ['tools', 'jobs', toolId],
    enabled: Boolean(toolId),
    queryFn: async () => {
      const { data } = await apiClient.get<{ jobs: JobDto[] }>(ENDPOINTS.jobs.list, { params: { toolId, take: 20 } });
      return data?.jobs ?? [];
    },
  });
}

/** One job, polled every two seconds until it settles. */
export function useToolJob(id: string | undefined) {
  return useQuery({
    queryKey: ['tools', 'job', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<JobDto>(ENDPOINTS.jobs.detail(id!))).data,
    refetchInterval: (query) => (query.state.data && isTerminalStatus(query.state.data.status) ? false : 2_000),
  });
}

export function useRunTool() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ toolId, input }: { toolId: string; input: Record<string, unknown> }) =>
      (await apiClient.post<JobDto>(ENDPOINTS.jobs.create, { toolId, input })).data,
    onSuccess: (_job, { toolId }) => void queryClient.invalidateQueries({ queryKey: ['tools', 'jobs', toolId] }),
  });
}

export function useCancelToolJob() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await apiClient.post(ENDPOINTS.jobs.cancel(id));
    },
    onSuccess: (_data, id) => void queryClient.invalidateQueries({ queryKey: ['tools', 'job', id] }),
  });
}

export interface OptionItem {
  value: string;
  label: string;
  detail?: string;
}

/**
 * A field's option set (`GET /options/:name`). `params` are the sibling values
 * its `optionsParams` names — a model list scoped to the chosen account.
 */
export function useOptionSet(source: string | undefined, params: Record<string, string | undefined>) {
  return useQuery({
    queryKey: ['options', source, params],
    enabled: Boolean(source),
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const clean = Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined && value !== ''));
      return (await apiClient.get<{ options: OptionItem[]; notice?: string }>(ENDPOINTS.options(source!), { params: clean })).data;
    },
  });
}

/** The vault's accounts of one type — names and ids only, never a secret. */
export function useCredentials(type: string | undefined) {
  return useQuery({
    queryKey: ['credentials', type],
    enabled: Boolean(type),
    queryFn: async () => {
      const { data } = await apiClient.get<CredentialDto[] | { data: CredentialDto[] }>(ENDPOINTS.credentials, { params: { type } });
      return Array.isArray(data) ? data : (data?.data ?? []);
    },
  });
}
