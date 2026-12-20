'use client';

import { useQuery, type QueryClient } from '@tanstack/react-query';
import type { AccountStatus, AccountStatusRow } from '@homelab/shared';
import { api } from '@/lib/api';

/** The one query every surface reads (`GET /gateway/account-status`). */
export const ACCOUNT_STATUS_KEY = ['gateway', 'account-status'] as const;

/**
 * Every gateway account's standing — signed out, flagged, cooling, ready — and
 * its fix (docs/flow-accounts.md, One status). The Overview, Settings →
 * Gateway and the phone all read this, so they cannot disagree.
 */
export function useAccountStatus() {
  return useQuery({ queryKey: ACCOUNT_STATUS_KEY, queryFn: () => api.gateway.accountStatus(), refetchInterval: 30_000 });
}

/** One account's row, when the status has it. */
export function standingOf(status: AccountStatus | undefined, credentialId: string | null | undefined, provider: string, account: string): AccountStatusRow | undefined {
  return status?.rows.find((row) => row.credentialId === credentialId && row.provider === provider && row.account === account);
}

/** After any fix — Check now, Finish, Unflag — every surface re-reads at once. */
export function refreshAccounts(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ['gateway'] });
  void queryClient.invalidateQueries({ queryKey: ['flow-capacity'] });
}
