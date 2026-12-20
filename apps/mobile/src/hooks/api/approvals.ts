import type { ApprovalDto, PublishingPreview, ReviewerDecision } from '@homelab/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

/**
 * Reviews waiting on a person. The queue polls while the app is open — a push
 * rings only for the topics this phone ticked (docs/mobile.md, Push).
 * A review meant for the phone (`provider: 'mobile'`) is listed first.
 */
export function useApprovals() {
  return useQuery({
    queryKey: ['approvals'],
    queryFn: async () => {
      const { data } = await apiClient.get<ApprovalDto[]>(ENDPOINTS.approvals.list);
      const pending = (Array.isArray(data) ? data : []).filter((entry) => entry.decision === 'PENDING');
      return [...pending].sort((a, b) => Number(b.provider === 'mobile') - Number(a.provider === 'mobile'));
    },
    refetchInterval: 15_000,
  });
}

export function useApproval(id: string | undefined) {
  return useQuery({
    queryKey: ['approval', id],
    enabled: Boolean(id),
    queryFn: async () => (await apiClient.get<ApprovalDto>(ENDPOINTS.approvals.detail(id!))).data,
  });
}

/** Publishers below the gate whose account is already full today — said above the buttons (ADR 0026). */
export function usePublishingPreview(runId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['run', runId, 'publishing-preview'],
    enabled: Boolean(runId) && enabled,
    queryFn: async () => (await apiClient.get<PublishingPreview[]>(ENDPOINTS.runs.publishingPreview(runId!))).data,
    refetchInterval: 60_000,
  });
}

export function useDecide(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { decision: ReviewerDecision; comment?: string }) =>
      (await apiClient.post<ApprovalDto>(ENDPOINTS.approvals.decide(id), input)).data,
    // Settled either way: a 400 "already decided" means someone else answered
    // first, and the refetch is what shows who.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['approvals'] });
      void queryClient.invalidateQueries({ queryKey: ['approval', id] });
    },
  });
}
