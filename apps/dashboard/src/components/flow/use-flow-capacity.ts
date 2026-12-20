'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { FlowCapacityDto } from '@homelab/shared';
import { api } from '@/lib/api';
import { useToast } from '@/components/ui/toast';

/**
 * The one query behind both Flow capacity views — the overview's summary and
 * the System page's roster — so they never disagree, and a credit read
 * started on one shows up on the other.
 */
export function useFlowCapacity() {
  return useQuery({
    queryKey: ['flow-capacity'],
    queryFn: api.system.flow,
    // Faster while a credit read is in flight, so the balance shows up when it lands.
    refetchInterval: (query) => (query.state.data?.some((row) => row.credits?.pending) ? 5_000 : 15_000),
  });
}

/** Starts a credit read for one gateway and patches the shared cache. */
export function useReadCredits(credentialId: string) {
  const queryClient = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: () => api.system.flowCredits(credentialId),
    onSuccess: (fresh) => {
      queryClient.setQueryData<FlowCapacityDto[]>(['flow-capacity'], (rows) =>
        (rows ?? []).map((row) => (row.credentialId === fresh.credentialId ? fresh : row)),
      );
      toast.success('Reading the balances — a browser page per account, so give it a minute or two');
    },
    onError: (error: Error) => toast.error(error.message),
  });
}

export const FLOW_STATE_DOT: Record<string, string> = {
  ready: 'bg-state-completed',
  pausing: 'bg-signal',
  busy: 'bg-signal pulse',
  resting: 'bg-text-faint',
};
