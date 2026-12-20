import type { AccountStatus, GatewayAccountCheck, GatewayRestartable, GatewayRoster, GatewaySession, LabSettings, VerifyPass } from '@homelab/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetch as streamingFetch } from 'expo/fetch';
import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { apiClient, apiUrl, authHeaders } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';
import { isAccountEvent, withProviderAuto } from '@/lib/accounts';
import { readEvents } from '@/lib/nova/sse';

/** What the nightly check last found for one account (docs/flow-accounts.md). */
export interface AccountCheckRow {
  provider: string;
  account: string;
  email: string | null;
  state: string;
  detail: string | null;
  checkedAt: string;
  credentialId: string;
}

export interface FlowAccountLimit {
  account: string;
  email: string | null;
  /** `busy` while it renders - one clip at a time; there is no pacing. */
  state: 'ready' | 'busy' | 'flagged';
  usable: boolean;
  today?: number;
  credits?: number | null;
  flagged_until?: string | null;
  /** Why Flow flagged it — "unusual activity", usually. */
  flag_reason?: string | null;
}

export { FINE_STATES } from '@/lib/accounts';

export function useGatewayCredential() {
  return useQuery({
    queryKey: ['gateway', 'default'],
    queryFn: async () => (await apiClient.get<{ credentialId: string | null }>(ENDPOINTS.gateway.default)).data.credentialId,
    staleTime: 10 * 60_000,
  });
}

/**
 * Every gateway account's standing and fix (`GET /gateway/account-status`) —
 * the same rows the dashboard's Overview and Settings → Gateway read, so the
 * phone's count is the dashboard's count.
 */
export function useAccountStatus() {
  return useQuery({
    queryKey: ['gateway', 'account-status'],
    queryFn: async () => (await apiClient.get<AccountStatus>(ENDPOINTS.gateway.accountStatus)).data,
    refetchInterval: 60_000,
  });
}

export function useAccountChecks() {
  return useQuery({
    queryKey: ['gateway', 'account-checks'],
    queryFn: async () => (await apiClient.get<{ lastRunAt: string | null; accounts: AccountCheckRow[] }>(ENDPOINTS.gateway.accountChecks)).data,
    refetchInterval: 5 * 60_000,
  });
}

export function useRoster(credentialId: string | null | undefined) {
  const restarting = useGatewayRestarting();
  return useQuery({
    queryKey: ['gateway', credentialId, 'roster'],
    enabled: Boolean(credentialId),
    queryFn: async () => (await apiClient.get<GatewayRoster>(ENDPOINTS.gateway.roster(credentialId!))).data,
    // While a restart is under way, often enough to show it back promptly.
    refetchInterval: restarting ? 3_000 : 60_000,
    retry: restarting ? false : 3,
  });
}

/** How long a restart is waited out before a silent gateway counts as a fault again. */
export const RESTART_WAIT_MS = 2 * 60_000;
const RESTART_KEY = ['gateway', 'restarting-until'] as const;

/**
 * Whether the gateway is expected to be restarting right now — after the
 * Restart button, or the restart a new account's sign-in schedules. Kept in
 * the query cache so the sign-in screen can set it and Accounts read it.
 */
export function useGatewayRestarting(): boolean {
  const { data: until } = useQuery<number | null>({ queryKey: RESTART_KEY, queryFn: () => null, enabled: false, initialData: null });
  const [, tick] = useState(0);
  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.max(0, until - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [until]);
  return typeof until === 'number' && Date.now() < until;
}

export function useMarkGatewayRestarting() {
  const queryClient = useQueryClient();
  return (restarting = true) => queryClient.setQueryData(RESTART_KEY, restarting ? Date.now() + RESTART_WAIT_MS : null);
}

/** Whether Restart reaches this gateway — only the container beside the API. */
export function useRestartable(credentialId: string | null | undefined) {
  return useQuery({
    queryKey: ['gateway', credentialId, 'restartable'],
    enabled: Boolean(credentialId),
    queryFn: async () => (await apiClient.get<GatewayRestartable>(ENDPOINTS.gateway.restartable(credentialId!))).data,
    staleTime: 5 * 60_000,
  });
}

export function useRestartGateway(credentialId: string | null | undefined) {
  const mark = useMarkGatewayRestarting();
  return useMutation({
    mutationFn: async () => (await apiClient.post<{ restarted: string }>(ENDPOINTS.gateway.restart(credentialId!), {}, { timeout: 90_000 })).data,
    onSuccess: () => mark(),
  });
}

/** Try one account now: the nightly probe, on demand. A page load, so up to three minutes. */
export function useCheckAccount(credentialId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ provider, account }: { provider: string; account: string }) =>
      (await apiClient.post<GatewayAccountCheck>(ENDPOINTS.gateway.check(credentialId!, account), { provider }, { timeout: 200_000 })).data,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['gateway'] }),
  });
}

/**
 * Check every account again: the verification pass the dashboard's Refresh
 * starts. Minutes long, so it is started and then polled.
 */
export function useVerifyPass(credentialId: string | null | undefined) {
  const queryClient = useQueryClient();
  const [passId, setPassId] = useState<string | null>(null);
  const pass = useQuery({
    queryKey: ['gateway', credentialId, 'verify', passId],
    enabled: Boolean(credentialId && passId),
    queryFn: async () => (await apiClient.get<VerifyPass>(ENDPOINTS.gateway.verifyPass(credentialId!, passId!))).data,
    refetchInterval: (query) => (query.state.data && !query.state.data.finished ? 2_000 : false),
  });
  // Each verdict lands on the roster as the pass goes; re-read it as it moves.
  useEffect(() => {
    if (!passId || !pass.data) return;
    void queryClient.invalidateQueries({ queryKey: ['gateway', credentialId, 'roster'] });
    if (pass.data.finished) void queryClient.invalidateQueries({ queryKey: ['gateway', 'account-checks'] });
  }, [passId, pass.data?.done, pass.data?.finished]);
  const start = useMutation({
    mutationFn: async () => (await apiClient.post<VerifyPass>(ENDPOINTS.gateway.verify(credentialId!))).data,
    onSuccess: (started) => setPassId(started.id),
  });
  const stop = useMutation({
    mutationFn: async () => (await apiClient.delete<VerifyPass>(ENDPOINTS.gateway.verifyPass(credentialId!, passId!))).data,
    onSuccess: () => void pass.refetch(),
  });
  return { pass: pass.data ?? null, running: Boolean(pass.data && !pass.data.finished), start, stop };
}

export function useFlowLimits(credentialId: string | null | undefined) {
  return useQuery({
    queryKey: ['gateway', credentialId, 'flow-limits'],
    enabled: Boolean(credentialId),
    queryFn: async () => (await apiClient.get<{ accounts: FlowAccountLimit[] }>(ENDPOINTS.gateway.flowLimits(credentialId!))).data,
    refetchInterval: 60_000,
  });
}

export function useUnflag(credentialId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (account: string) => (await apiClient.post(ENDPOINTS.gateway.unflag(credentialId!, account))).data,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['gateway'] }),
  });
}

/** The operator fixed what an account could not make — its image or music tool did not run. */
export function useClearMissing(credentialId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ account, provider, kind }: { account: string; provider: string; kind: string }) =>
      (await apiClient.post(ENDPOINTS.gateway.capable(credentialId!, account), { provider, kind })).data,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['gateway'] }),
  });
}

/**
 * Removes an account: its profile directory on the gateway — cookies, identity,
 * every provider signed in there. Irreversible; the gateway restarts to drop it
 * once no render is running.
 */
export function useRemoveAccount(credentialId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (account: string) =>
      (await apiClient.delete<{ id: string; deleted: boolean; restart_required: boolean }>(ENDPOINTS.gateway.account(credentialId!, account))).data,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['gateway'] }),
  });
}

/** Signs one account out of one provider — Flow and Gemini together, being one Google login. */
export function useSignOutAccount(credentialId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ provider, account }: { provider: string; account: string }) =>
      (await apiClient.post<{ id: string; signed_out: string[]; cookies_removed: number; restart_required: boolean }>(ENDPOINTS.gateway.signOut(credentialId!, account), { provider })).data,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['gateway'] }),
  });
}

/**
 * Opens the gateway's Firefox on an account's source profile, for a sign-in.
 * `create` makes a brand-new profile — adding an account — and 409s on a name
 * that exists, where a plain sign-in 404s on one that does not.
 */
export async function openSignIn(credentialId: string, provider: string, account: string, create = false): Promise<GatewaySession> {
  return (await apiClient.post<GatewaySession>(ENDPOINTS.gateway.sessions(credentialId), { provider, account, target: 'source', create })).data;
}

/** The display session open on the gateway right now, if any — one at a time. */
export async function currentSignIn(credentialId: string): Promise<GatewaySession | null> {
  const session = (await apiClient.get<GatewaySession | null>(ENDPOINTS.gateway.current(credentialId))).data;
  return session && session.seconds_left > 0 ? session : null;
}

export async function viewerTicket(credentialId: string, sessionId: string): Promise<string> {
  return (await apiClient.post<{ ticket: string }>(ENDPOINTS.gateway.ticket(credentialId, sessionId))).data.ticket;
}

export async function extendSignIn(credentialId: string, sessionId: string): Promise<void> {
  await apiClient.post(ENDPOINTS.gateway.extend(credentialId, sessionId));
}

export async function finishSignIn(credentialId: string, sessionId: string): Promise<{ signed_in?: boolean | null; restart_required?: boolean }> {
  return (await apiClient.post<{ signed_in?: boolean | null; restart_required?: boolean }>(ENDPOINTS.gateway.finish(credentialId, sessionId), {}, { timeout: 120_000 })).data;
}

/** One account's own Auto switch for the automatic checks: on, off, or null to follow its provider. */
export function useSetAccountAuto(credentialId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ provider, account, auto }: { provider: string; account: string; auto: boolean | null }) =>
      (await apiClient.patch(ENDPOINTS.gateway.recovery(credentialId!, account), { provider, auto })).data,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['gateway'] }),
  });
}

/** The lab settings, read for the automatic checks' per-provider switches. */
export function useRecoverySettings() {
  return useQuery({
    queryKey: ['settings', 'lab'],
    queryFn: async () => (await apiClient.get<LabSettings>(ENDPOINTS.settings.lab)).data,
    select: (settings) => settings.recovery,
  });
}

/** Turn a provider's automatic checks on or off — the whole `auto` map is saved. */
export function useSetProviderAuto() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ provider, on }: { provider: string; on: boolean }) => {
      const current = queryClient.getQueryData<LabSettings>(['settings', 'lab'])?.recovery;
      return (await apiClient.put<LabSettings>(ENDPOINTS.settings.lab, { recovery: { auto: withProviderAuto(current, provider, on) } })).data;
    },
    onSuccess: (settings) => queryClient.setQueryData(['settings', 'lab'], settings),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['gateway'] }),
  });
}

/**
 * Live account changes while the screen is open and the app is in front: the
 * lab's event stream (`GET /jobs/stream`), refreshing the account reads on
 * every `account.status` — a re-check finishing, a sign-in, a switch flipped
 * on the dashboard. Reconnects after a drop; the 60 s poll stays the fallback.
 */
export function useLiveAccounts(enabled = true) {
  const queryClient = useQueryClient();
  const [active, setActive] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    if (!enabled || !active) return;
    const controller = new AbortController();
    void (async () => {
      let delay = 2_000;
      while (!controller.signal.aborted) {
        try {
          const response = await streamingFetch(apiUrl(ENDPOINTS.jobs.stream), {
            headers: { ...authHeaders(), Accept: 'text/event-stream' },
            signal: controller.signal,
          });
          if (!response.ok) throw new Error(String(response.status));
          delay = 2_000;
          // Coming back after a drop may have missed a change: read afresh once.
          void queryClient.invalidateQueries({ queryKey: ['gateway'] });
          for await (const event of readEvents<unknown>(response)) {
            if (isAccountEvent(event)) void queryClient.invalidateQueries({ queryKey: ['gateway'] });
          }
        } catch {
          // Dropped, refused or aborted — the loop decides which.
        }
        if (controller.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 30_000);
      }
    })();
    return () => controller.abort();
  }, [enabled, active, queryClient]);
}
