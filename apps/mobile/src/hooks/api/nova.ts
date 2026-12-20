import {
  isTerminalRunStatus,
  isTerminalStatus,
  type AntigravityReadiness,
  type BrainGraph,
  type BrainNeuron,
  type JobDto,
  type JobStats,
  type LabSettings,
  type NovaActivity,
  type NovaConversationDto,
  type NovaConversationSummary,
  type VoiceSettings,
  type WorkflowRunDto,
} from '@homelab/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

/**
 * Nova's data, as TanStack Query hooks. Screens call these and never Axios
 * (zivochat's rule). Keys are `['nova', …]`; the conversation list is the one
 * persisted to disk so the home screen paints on a cold start.
 */

export interface AntigravityModel {
  id: string;
  label: string;
  agentic: boolean;
  reasoningEfforts: string[];
}

export function useConversations() {
  return useQuery({
    queryKey: ['nova', 'conversations'],
    queryFn: async () => {
      const { data } = await apiClient.get<{ data: NovaConversationSummary[] }>(ENDPOINTS.nova.conversations);
      return data.data ?? [];
    },
  });
}

export function useConversation(id: string | undefined) {
  return useQuery({
    queryKey: ['nova', 'conversation', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<NovaConversationDto>(ENDPOINTS.nova.conversation(id!))).data,
  });
}

export function useActivity(id: string | undefined) {
  return useQuery({
    queryKey: ['nova', 'activity', id],
    enabled: Boolean(id),
    queryFn: async () => {
      const { data } = await apiClient.get<NovaActivity[]>(ENDPOINTS.nova.activity(id!));
      return Array.isArray(data) ? data : [];
    },
  });
}

/** What a new conversation needs: a ready account and an agentic model. */
export function useNovaSetup() {
  const accounts = useQuery({
    queryKey: ['nova', 'accounts'],
    queryFn: async () =>
      (
        await apiClient.get<{ data: AntigravityReadiness[]; recommendedAccountId: string | null }>(
          ENDPOINTS.antigravity.readiness,
        )
      ).data,
  });
  const models = useQuery({
    queryKey: ['nova', 'models'],
    staleTime: 10 * 60_000,
    queryFn: async () => (await apiClient.get<{ data: AntigravityModel[] }>(ENDPOINTS.antigravity.models)).data.data ?? [],
  });
  return { accounts, models };
}

/**
 * The conversation to start: the recommended (or first ready) account and the
 * first *agentic* model — the registry's first key is an image model, and
 * Nova opened every conversation on it until the dashboard learned this.
 */
export function pickNewConversation(
  accounts: { data: AntigravityReadiness[]; recommendedAccountId: string | null } | undefined,
  models: AntigravityModel[] | undefined,
): { credentialId: string; model: string } | { problem: string } {
  const list = accounts?.data ?? [];
  const account = list.find((entry) => entry.id === accounts?.recommendedAccountId) ?? list.find((entry) => entry.ready);
  const model = models?.find((entry) => entry.agentic) ?? models?.[0];
  if (!account) {
    return {
      problem:
        list.length === 0
          ? 'No Antigravity account is connected. Add one on the dashboard’s Antigravity page.'
          : 'No Antigravity account is ready right now. Check the Antigravity page.',
    };
  }
  if (!model) return { problem: 'Antigravity published no models to talk on.' };
  return { credentialId: account.id, model: model.id };
}

export function useCreateConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { credentialId: string; model: string }) =>
      (await apiClient.post<NovaConversationDto>(ENDPOINTS.nova.conversations, input)).data,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] }),
  });
}

export function useDeleteConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => (await apiClient.delete<{ deleted: boolean }>(ENDPOINTS.nova.conversation(id))).data,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] }),
  });
}

/** Clear all history. A conversation still answering is kept and counted as skipped. */
export function useClearHistory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => (await apiClient.delete<{ deleted: number; skipped: number }>(ENDPOINTS.nova.conversations)).data,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['nova'] }),
  });
}

/** How many jobs are in each state — the home screen's glance at the lab. */
export function useJobStats() {
  return useQuery({
    queryKey: ['jobs', 'stats'],
    queryFn: async () => (await apiClient.get<JobStats>(ENDPOINTS.jobs.stats)).data,
    refetchInterval: 15_000,
  });
}

export function useRenameConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, title }: { id: string; title: string }) =>
      (await apiClient.patch<NovaConversationDto>(ENDPOINTS.nova.conversation(id), { title })).data,
    onSuccess: (_data, { id }) => {
      void queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['nova', 'conversation', id] });
    },
  });
}

/** The *Asks first* switch: `nova.autoApprove` off means every spend asks. */
export function useLabSettings() {
  return useQuery({
    queryKey: ['settings', 'lab'],
    queryFn: async () => (await apiClient.get<LabSettings>(ENDPOINTS.settings.lab)).data,
  });
}

export function useSetAutoApprove() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (autoApprove: boolean) =>
      (await apiClient.put<LabSettings>(ENDPOINTS.settings.lab, { nova: { autoApprove } })).data,
    onSuccess: (settings) => queryClient.setQueryData(['settings', 'lab'], settings),
  });
}

/** *Run harmless tools without asking* — `nova.autoApproveSafe`, read by the API's gate. */
export function useSetAutoApproveSafe() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (autoApproveSafe: boolean) =>
      (await apiClient.put<LabSettings>(ENDPOINTS.settings.lab, { nova: { autoApproveSafe } })).data,
    onSuccess: (settings) => queryClient.setQueryData(['settings', 'lab'], settings),
  });
}

/** Nova's memory as a graph — the same query key the dashboard uses, drawn by the orb and the brain. */
export function useBrainGraph() {
  return useQuery({
    queryKey: ['nova', 'brain'],
    queryFn: async () => (await apiClient.get<BrainGraph>(ENDPOINTS.nova.memoryGraph)).data,
    staleTime: 60_000,
  });
}

/** One neuron, with what it holds and what it connects to. */
export function useNeuron(id: string | null) {
  return useQuery({
    queryKey: ['nova', 'neuron', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<BrainNeuron>(ENDPOINTS.nova.memoryNeuron, { params: { id } })).data,
  });
}

/**
 * Changes what the server reads of Nova's voice — whether she speaks replies
 * and waits for her name. Which voice speaks is this phone's own choice.
 */
export function useSetVoice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (voice: Partial<VoiceSettings>) =>
      (await apiClient.put<LabSettings>(ENDPOINTS.settings.lab, { voice })).data,
    onSuccess: (settings) => queryClient.setQueryData(['settings', 'lab'], settings),
  });
}

/** A job a turn started — polled until it settles, so the shelf fills itself. */
export function useJob(id: string | undefined) {
  return useQuery({
    queryKey: ['nova', 'job', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<JobDto>(ENDPOINTS.jobs.detail(id!))).data,
    refetchInterval: (query) => (query.state.data && isTerminalStatus(query.state.data.status) ? false : 4_000),
  });
}

export function useRun(id: string | undefined) {
  return useQuery({
    queryKey: ['nova', 'run', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<WorkflowRunDto>(ENDPOINTS.runs.detail(id!))).data,
    refetchInterval: (query) => (query.state.data && isTerminalRunStatus(query.state.data.status) ? false : 5_000),
  });
}

export function useCancelWork() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ref: { jobId?: string; runId?: string }) => {
      if (ref.runId) await apiClient.post(ENDPOINTS.runs.cancel(ref.runId));
      else if (ref.jobId) await apiClient.post(ENDPOINTS.jobs.cancel(ref.jobId));
    },
    onSuccess: (_data, ref) => {
      if (ref.runId) void queryClient.invalidateQueries({ queryKey: ['nova', 'run', ref.runId] });
      if (ref.jobId) void queryClient.invalidateQueries({ queryKey: ['nova', 'job', ref.jobId] });
    },
  });
}
