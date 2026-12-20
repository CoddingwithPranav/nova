'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Download, ExternalLink, ImageOff, KeyRound, LogIn, LogOut, Monitor, Pencil, Plug, Plus, Power, RefreshCw, ShieldAlert, Trash2, VideoOff, VolumeX } from 'lucide-react';
import {
  accountNeedsPerson,
  accountProblemOf,
  autoFor,
  RECOVERABLE_PROVIDERS,
  type LabSettingsUpdate,
  GATEWAY_PROVIDER_LABEL,
  profilesForProvider,
  type AccountMissing,
  type AccountProblem,
  type AccountStatus,
  type AccountStatusRow,
  type CredentialDto,
  type CredentialTypeSpec,
  type GatewayAccount,
  type GatewayAccountCheck,
  type GatewayRoster,
  type GatewaySession,
  type GatewaySessionVerdict,
  type VerifyPass,
  everyAccountQueue,
  providerSignInQueue,
  signInQueue,
  type SignInQueueItem,
} from '@homelab/shared';
import { api, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm';
import { CopyBlock } from '@/components/settings/setup-guide';
import { ChannelsCard } from '@/components/settings/gateway-channels';
import { GatewayConsole } from '@/components/browser-console';
import { CredentialDialog } from '@/components/settings/integrations';
import { Modal } from '@/components/ui/modal';
import { refreshAccounts, standingOf, useAccountStatus } from '@/components/gateway/use-account-status';

/**
 * Settings → Gateway: the AI gateway's accounts, and the two ways a session
 * gets into it.
 *
 * *Import* is the one-liner run on the computer whose Firefox is signed in;
 * it snapshots the provider cookies (nothing else) and uploads them under a
 * fifteen-minute token. *Sign in* opens the gateway's own Firefox on the
 * profile that needs a person and shows it here, so the session the provider
 * issues is bound to the gateway's IP and browser — the only place it is any
 * use. A Google sign-in fixes Flow and Gemini at once (one source profile
 * serves both); a Cloudflare challenge lives in the provider's runtime profile
 * and is cleared with *Fix challenge*.
 */
export function GatewayPanel() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const gateways = useQuery({ queryKey: ['credentials', 'api-wrapper'], queryFn: () => api.credentials.list('api-wrapper') });
  const preferred = useQuery({ queryKey: ['gateway', 'default'], queryFn: api.gateway.defaultCredential });
  const [chosen, setChosen] = useState<string | null>(null);
  const credentialId = chosen ?? preferred.data?.credentialId ?? gateways.data?.[0]?.id ?? null;

  /**
   * A verification pass: actually trying each account.
   *
   * The roster below is a cached read — the gateway builds it "without doing
   * any work", so an expired Google session is reported as ready with the
   * expiry sitting in `detail`, and the page could never answer "which account
   * is not signed in". This is the read that costs a page load per browser
   * account, which is why it is a polled pass and not one long request.
   */
  const [passId, setPassId] = useState<string | null>(null);
  const pass = useQuery({
    queryKey: ['gateway', credentialId, 'verify', passId],
    queryFn: () => api.gateway.readVerify(credentialId!, passId!),
    enabled: Boolean(credentialId && passId),
    // While it runs, often enough to watch; once finished, never again.
    refetchInterval: (query) => (query.state.data && !query.state.data.finished ? 2_000 : false),
  });
  const verifying = Boolean(pass.data && !pass.data.finished);

  const verify = useMutation({
    mutationFn: () => api.gateway.startVerify(credentialId!),
    onSuccess: (started) => setPassId(started.id),
    onError: (error: Error) => toast.error(error.message),
  });

  const stopVerify = useMutation({
    mutationFn: () => api.gateway.stopVerify(credentialId!, passId!),
    onError: (error: Error) => toast.error(error.message),
  });

  // Each account's verdict is written onto the pool as the pass goes, so the
  // roster is what carries them: re-read it while a pass runs, and once more
  // when it ends.
  useEffect(() => {
    if (!passId || !pass.data) return;
    void queryClient.invalidateQueries({ queryKey: ['gateway', credentialId, 'accounts'] });
  }, [passId, pass.data?.done, pass.data?.finished]);

  /**
   * Until when the gateway is expected back from a restart — the operator's,
   * or the one a sign-in of a new account schedules. While it lasts a roster
   * that does not answer is the restart, not a fault: polled every 3 s and
   * said so, instead of "fetch failed".
   */
  const [restartingUntil, setRestartingUntil] = useState<number | null>(null);
  const restarting = restartingUntil !== null && Date.now() < restartingUntil;

  const roster = useQuery({
    queryKey: ['gateway', credentialId, 'accounts'],
    queryFn: () => api.gateway.accounts(credentialId!),
    enabled: Boolean(credentialId),
    // A sign-in in progress and a restart after an import both change this.
    refetchInterval: (query) =>
      restarting ? 3_000 : query.state.data?.session || query.state.data?.restart_required ? 5_000 : 30_000,
    retry: false,
  });

  // Back once the roster answers again, or after two minutes whatever it says.
  useEffect(() => {
    if (restartingUntil === null) return;
    if (roster.isSuccess && !roster.isFetching && roster.dataUpdatedAt > restartingUntil - RESTART_WAIT_MS + 5_000) {
      setRestartingUntil(null);
      return;
    }
    const left = restartingUntil - Date.now();
    const timer = window.setTimeout(() => setRestartingUntil(null), Math.max(0, left));
    return () => window.clearTimeout(timer);
  }, [restartingUntil, roster.isSuccess, roster.isFetching, roster.dataUpdatedAt]);

  // A fetch can fail for a reason this page never saw coming: importing
  // sessions restarts the gateway too (`admin: new accounts imported`), but
  // that import is a line the operator runs on their own machine — nothing
  // here calls it, so nothing here set `restartingUntil` first. Without this,
  // the very first failed poll after an import went straight to the hard
  // "gateway did not answer" card instead of the same "picks it up as soon as
  // it answers" grace every button-triggered restart already gets.
  // Only for a gateway that did not answer: one that answered "wrong key" is
  // not restarting, and calling it that hid a key mismatch for an afternoon
  // (2026-10-31) behind "picks it up as soon as it answers".
  const fault = roster.isError ? gatewayFault(roster.error) : null;
  useEffect(() => {
    if (fault === 'unreachable' && restartingUntil === null) setRestartingUntil(Date.now() + RESTART_WAIT_MS);
  }, [fault, restartingUntil]);

  const restartable = useQuery({
    queryKey: ['gateway', credentialId, 'restartable'],
    queryFn: () => api.gateway.restartable(credentialId!),
    enabled: Boolean(credentialId),
    staleTime: 5 * 60_000,
  });
  const confirm = useConfirm();
  const restart = useMutation({
    mutationFn: () => api.gateway.restart(credentialId!),
    onSuccess: () => {
      toast.success('The gateway is restarting — back in under a minute.');
      setRestartingUntil(Date.now() + RESTART_WAIT_MS);
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const askRestart = async () => {
    const ok = await confirm({
      title: 'Restart the gateway?',
      body:
        'Its browsers close and it starts again, usually within a minute. A Flow render or a sign-in open right now is ' +
        'interrupted; jobs go back in the queue and resume, nothing is lost.',
      confirmLabel: 'Restart',
      danger: true,
    });
    if (ok) restart.mutate();
  };

  /** Check now: the verdict of each account tried by hand, by `provider/account`. */
  const [checks, setChecks] = useState<Record<string, GatewayAccountCheck | { error: string }>>({});
  const [checkingNow, setCheckingNow] = useState<ReadonlySet<string>>(new Set());
  const checkAccount = async (provider: Provider, account: string) => {
    const key = `${provider}/${account}`;
    setCheckingNow((now) => new Set(now).add(key));
    try {
      const result = await api.gateway.checkAccount(credentialId!, provider, account);
      setChecks((all) => ({ ...all, [key]: result }));
      refreshAccounts(queryClient);
    } catch (error) {
      setChecks((all) => ({ ...all, [key]: { error: (error as Error).message } }));
    } finally {
      setCheckingNow((now) => {
        const next = new Set(now);
        next.delete(key);
        return next;
      });
    }
  };

  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<CredentialDto | null>(null);
  const [manage, setManage] = useState(false);
  const [addingAccount, setAddingAccount] = useState(false);
  const types = useQuery({ queryKey: ['credential-types'], queryFn: api.credentials.types });
  const spec = (types.data ?? []).find((entry: CredentialTypeSpec) => entry.type === 'api-wrapper');
  const [session, setSession] = useState<GatewaySession | null>(null);
  /**
   * Signing in every account that needs it, one after another: the console's
   * Next saves the current one and opens the next (operator, 2026-10-18).
   * `restart` remembers that one of them was a new account — the gateway
   * holds that restart until the sign-in browser is closed.
   */
  const [queue, setQueue] = useState<{ items: SignInQueueItem[]; index: number; restart: boolean } | null>(null);
  // A session the operator closed the dialog on without Finish. The gateway
  // still has it open, so the roster keeps reporting it — and without this
  // the resume below would reopen the dialog the instant it was dismissed,
  // which looked like a dialog that flickered and would not close.
  const [dismissed, setDismissed] = useState<string | null>(null);
  /** The account whose name is being asked for, and what the jar reported. */
  const [renaming, setRenaming] = useState<{ id: string; detected: string[] } | null>(null);

  const [capturing, setCapturing] = useState(false);
  const captureInspiration = useMutation({
    mutationFn: (index: number) => api.gateway.captureInspiration(credentialId!, index),
    onSuccess: (result) => {
      setCapturing(false);
      toast.success(
        result.artifactId
          ? `Captured — saved to Files (${result.category ?? 'uncategorised'}).`
          : `Captured (${result.category ?? 'uncategorised'}), but no example clip was found on that card.`,
      );
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const rename = useMutation({
    mutationFn: ({ id, label }: { id: string; label: string }) => api.gateway.renameAccount(credentialId!, id, label),
    onSuccess: () => {
      setRenaming(null);
      void queryClient.invalidateQueries({ queryKey: ['gateway', credentialId] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  useEffect(() => {
    // Resume a session after a reload — the browser on the gateway is still open.
    const open = roster.data?.session;
    if (open && !session && open.id !== dismissed) setSession(open);
  }, [roster.data?.session, session, dismissed]);

  const open = useMutation({
    mutationFn: async (input: { provider: Provider; account: string; target: 'source' | 'runtime'; create: boolean }) => {
      // One display, one session: a browser left open (× without Finish, or
      // another tab) used to make this a 409 the operator had to resolve by
      // hand. It is finished here first, then the new one opens.
      const current = (await api.gateway.currentSession(credentialId!)).session;
      if (current) await api.gateway.finishSession(credentialId!, current.id).catch(() => undefined);
      return api.gateway.openSession(credentialId!, input);
    },
    onSuccess: (opened) => setSession(opened),
    onError: (error: Error) => {
      toast.error(error.message);
      // A queue whose next browser would not open ends here; Sign in all
      // starts again from whatever still needs a sign-in.
      setQueue(null);
    },
  });

  const finished = (verdict: GatewaySessionVerdict) => {
    setSession(null);
    // Asked at the moment the operator knows which account they just used.
    // The detected address is a suggestion, not the answer: a profile holding
    // two Google logins reports whichever Google calls default.
    if (verdict.signed_in === true && verdict.provider !== 'oauth') {
      setRenaming({ id: verdict.account, detected: verdict.google_accounts ?? [] });
    }
    const google = verdict.google_accounts ?? [];
    if (verdict.signed_in === true) {
      toast.success(`Signed in${google.length === 1 ? ` as ${google[0]}` : ''}: ${verdict.providers?.join(', ')}.`);
    } else if (verdict.signed_in === false) {
      toast.error('The profile holds no sign-in yet. Open it again and complete the login.');
    } else {
      toast.success('Browser closed; the account is back in rotation.');
    }
    // One Firefox profile keeps one cookie jar, and Google's multi-login puts
    // several accounts in it — every wrapper reading that jar then follows
    // whichever Google calls default. That is "I signed one in and it changed
    // the others", and it is invisible unless somebody says so.
    if (google.length > 1) {
      toast.error(
        `This profile now holds ${google.length} Google accounts (${google.join(', ')}). Everything reading it follows ${google[0]}. ` +
          'Sign the others out in that browser, or use Add account for a profile of its own.',
      );
    }
    if (verdict.restart_required) {
      toast.info('A new account: the gateway is restarting to load it (about a minute). Check now once it is back.');
      setRestartingUntil(Date.now() + RESTART_WAIT_MS);
    }
    refreshAccounts(queryClient);
  };

  /**
   * Move a sign-in queue on from the window just closed, by Next or Skip: open
   * the next account, or end the queue on the last one. A skipped last account
   * ends quietly — there is no login to name.
   */
  const advance = (verdict: GatewaySessionVerdict, skipped: boolean) => {
    if (!queue) return;
    if (session) setDismissed(session.id);
    setSession(null);
    const restart = queue.restart || verdict.restart_required;
    const following = queue.items[queue.index + 1];
    if (!following) {
      setQueue(null);
      if (skipped) {
        if (restart) {
          toast.info('A new account: the gateway restarts to load it once this browser has been closed a minute.');
          setRestartingUntil(Date.now() + RESTART_WAIT_MS);
        }
        refreshAccounts(queryClient);
      } else {
        finished({ ...verdict, restart_required: restart });
      }
      return;
    }
    setQueue({ ...queue, index: queue.index + 1, restart });
    refreshAccounts(queryClient);
    openQueued(following);
  };

  // One status for every surface: flags live only in Flow's budget, and the
  // checks (Finish, Unflag, the live watch) only in the lab — this merges them.
  const status = useAccountStatus();
  const toSignIn = signInQueue((status.data?.rows ?? []).filter((row) => row.credentialId === credentialId));
  const openQueued = (item: SignInQueueItem) =>
    open.mutate({ provider: item.provider as Provider, account: item.account, target: 'source', create: false });
  // Every Facebook account, the ones needing a sign-in first.
  const facebookToSignIn = providerSignInQueue('facebook', credentialId ?? '', status.data?.rows ?? []);
  // Every account of every provider, signed in or not: look, press Next, sign
  // in only where it is needed (operator, 2026-10-18).
  const everyAccount = everyAccountQueue(credentialId ?? '', status.data?.rows ?? [], roster.data);
  const startQueue = (items: SignInQueueItem[]) => {
    if (items.length === 0) return;
    setQueue({ items, index: 0, restart: false });
    openQueued(items[0]!);
  };
  const unflagAccount = useMutation({
    mutationFn: (account: string) => api.gateway.unflag(credentialId!, account),
    onSuccess: () => {
      toast.success('Flag cleared — back in rotation.');
      refreshAccounts(queryClient);
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const clearMissing = useMutation({
    mutationFn: ({ provider, account, kind }: { provider: Provider; account: string; kind: string }) =>
      api.gateway.capable(credentialId!, account, provider, kind),
    onSuccess: (_result, { kind }) => {
      toast.success(`Marked as able to make ${kind} again.`);
      refreshAccounts(queryClient);
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const signOutAccount = useMutation({
    mutationFn: ({ provider, account }: { provider: Provider; account: string }) => api.gateway.signOut(credentialId!, account, provider),
    onSuccess: (result) => {
      toast.success(`Removed ${result.id} from ${result.signed_out.map((slug) => GATEWAY_PROVIDER_LABEL[slug] ?? slug).join(' and ')}. The gateway restarts once nothing is rendering.`);
      refreshAccounts(queryClient);
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const askSignOut = (provider: Provider, account: string) => {
    const google = provider === 'flow' || provider === 'gemini';
    void confirm({
      title: `Remove ${account} from ${GATEWAY_PROVIDER_LABEL[provider] ?? provider}?`,
      danger: true,
      confirmLabel: 'Remove',
      body: google
        ? 'Its Google login is deleted from the gateway. Flow and Gemini share that login, so it leaves both; its ChatGPT and Qwen sign-ins stay. The gateway restarts once no video is rendering. To add it back, sign in again.'
        : `Its ${GATEWAY_PROVIDER_LABEL[provider] ?? provider} login is deleted from the gateway; the profile and its other providers stay. The gateway restarts once no video is rendering. To add it back, sign in again.`,
    }).then((ok) => ok && signOutAccount.mutate({ provider, account }));
  };

  if (gateways.isLoading) return <p className="text-xs text-text-dim">Loading…</p>;
  if (!credentialId || !gateways.data?.length) {
    return (
      <>
        <section className="panel px-4 py-6 text-xs text-text-dim">
          <p className="text-text">No AI gateway is configured.</p>
          <p className="mt-2">
            The container beside this API is seeded automatically from <code className="font-code">GATEWAY_URL</code> and{' '}
            <code className="font-code">GATEWAY_API_KEY</code> — if it has gone missing, restarting the API brings it
            back. Add one by hand for a gateway somewhere else: a desktop behind a tunnel, or a second machine.
          </p>
          <Button className="mt-3" icon={<Plus className="size-3" />} onClick={() => setAdding(true)}>
            Add gateway
          </Button>
        </section>
        {adding && spec ? (
          <CredentialDialog spec={spec} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); void queryClient.invalidateQueries({ queryKey: ['credentials'] }); }} />
        ) : null}
      </>
    );
  }

  return (
    <div className="space-y-4">
      <GatewayList gateways={gateways.data} value={credentialId} onChange={setChosen} onAdd={() => setAdding(true)} onEdit={setEditing} />

      <ImportCard credentialId={credentialId} roster={roster.data} />

      <ChannelsCard credentialId={credentialId} />

      <section className="panel">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line-bright/30 px-4 py-3">
          <div className="mr-auto flex min-w-0 items-center gap-2">
            <Monitor className="size-4 shrink-0 text-text-dim" aria-hidden />
            <h3 className="font-display text-[15px] font-semibold text-text">Accounts</h3>
            {roster.data ? <AttentionNote roster={roster.data} status={status.data} credentialId={credentialId} /> : null}
          </div>
          {/* Wraps under the title on a narrow screen; what needs a person comes first. */}
          <div className="flex flex-wrap items-center gap-1.5">
              {toSignIn.length > 0 ? (
                <Button
                  size="sm"
                  variant="primary"
                  icon={<LogIn className="size-3" />}
                  onClick={() => startQueue(toSignIn)}
                  disabled={open.isPending || Boolean(session)}
                  title="Open every account that needs a sign-in, one after another — Next in the browser moves to the next"
                >
                  Sign in all ({toSignIn.length})
                </Button>
              ) : null}
              <Button size="sm" icon={<Plus className="size-3" />} onClick={() => setAddingAccount(true)} disabled={open.isPending || Boolean(session)} title="Sign in to a new profile in the gateway's own browser — no export from another computer">
                Add account
              </Button>
              {facebookToSignIn.length > 0 ? (
                <Button
                  size="sm"
                  icon={<LogIn className="size-3" />}
                  onClick={() => startQueue(facebookToSignIn)}
                  disabled={open.isPending || Boolean(session)}
                  title="Open each Facebook account in turn, the ones needing a sign-in first — Next moves to the next"
                >
                  Sign in Facebook ({facebookToSignIn.length})
                </Button>
              ) : null}
              {everyAccount.length > 0 ? (
                <Button
                  size="sm"
                  icon={<LogIn className="size-3" />}
                  onClick={() => startQueue(everyAccount)}
                  disabled={open.isPending || Boolean(session)}
                  title="Open every account in turn, profile by profile — its Google login (Flow, Gemini, YouTube), Qwen on the same Gmail, then ChatGPT, Facebook, TikTok — signed in or not. Sign in where needed, Next moves on."
                >
                  Every account ({everyAccount.length})
                </Button>
              ) : null}
              {roster.data?.providers['tiktok-ads'] ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Download className="size-3" />}
                  onClick={() => setCapturing(true)}
                  title="Open the inspiration/templates tab and capture one template by its grid position — count it while browsing with Browse Inspiration"
                >
                  Capture template
                </Button>
              ) : null}
              <Button size="sm" variant={manage ? 'default' : 'ghost'} onClick={() => setManage((on) => !on)} title="Show Sign in and Fix challenge on every account, for a deliberate re-login">
                Manage
              </Button>
              {restartable.data?.restartable ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Power className="size-3" />}
                  disabled={restart.isPending || restarting}
                  onClick={() => void askRestart()}
                  title="Restart the gateway container — for a gateway that stopped answering or misbehaves"
                >
                  Restart
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                icon={<RefreshCw className={`size-3 ${verifying || roster.isFetching ? 'animate-spin' : ''}`} />}
                disabled={verify.isPending}
                onClick={() => (verifying ? stopVerify.mutate() : verify.mutate())}
                title={
                  verifying
                    ? 'Stop checking. What it has already found is kept.'
                    : 'Actually try every account — the list itself is a cached read that never contacts a provider, so an expired session shows as ready until this runs. A page load per browser account, so it takes minutes.'
                }
              >
                {verifying ? 'Stop' : 'Refresh'}
              </Button>
          </div>
        </div>
        {restarting && fault !== 'key' && (roster.error || roster.isFetching) ? (
          <p className="flex items-center gap-2 px-4 py-3 text-xs text-state-running">
            <RefreshCw className="size-3 shrink-0 animate-spin" aria-hidden />
            The gateway is starting up. This page picks it up as soon as it answers.
          </p>
        ) : fault === 'key' ? (
          <div className="space-y-2 px-4 py-4 text-xs">
            <p className="flex items-start gap-2 text-state-failed">
              <KeyRound className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>
                The gateway is running, but it refused this lab&apos;s key. The key saved for{' '}
                <span className="text-text">{gateways.data.find((row) => row.id === credentialId)?.name ?? 'this gateway'}</span> is
                not the gateway&apos;s <code className="font-code">WRAPPER_API_KEY</code>.
              </span>
            </p>
            <p className="max-w-[65ch] text-text-dim">
              Paste the gateway&apos;s key into this gateway&apos;s settings — on a server, <code className="font-code">deploy.sh</code> wrote it
              to <code className="font-code">GATEWAY_API_KEY</code>.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="primary"
                icon={<KeyRound className="size-3" />}
                onClick={() => setEditing(gateways.data.find((row) => row.id === credentialId) ?? null)}
              >
                Edit key
              </Button>
              <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3" />} onClick={() => void roster.refetch()}>
                Try again
              </Button>
            </div>
          </div>
        ) : roster.error ? (
          <div className="space-y-2 px-4 py-3 text-xs">
            <p className="flex items-start gap-2 text-state-failed">
              <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
              <span className="break-words">{(roster.error as Error).message}</span>
            </p>
            {restartable.data?.restartable ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="primary" icon={<Power className="size-3" />} disabled={restart.isPending} onClick={() => void askRestart()}>
                  Restart gateway
                </Button>
                <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3" />} onClick={() => void roster.refetch()}>
                  Try again
                </Button>
              </div>
            ) : restartable.data?.reason ? (
              <p className="text-text-dim">{restartable.data.reason}</p>
            ) : null}
          </div>
        ) : roster.data ? (
          <>
            <AutoChecksBar />
            {pass.data ? <VerifyProgress pass={pass.data} /> : null}
          <Roster
            roster={roster.data}
            manage={manage}
            busy={open.isPending || Boolean(session)}
            // Never `create`: a row is a profile that exists, and inventing
            // one under its name is how a sign-in opened somebody else's jar.
            onRename={(account) => setRenaming({ id: account.id, detected: account.email ? [account.email] : [] })}
            checks={checks}
            checking={checkingNow}
            status={status.data}
            credentialId={credentialId}
            onUnflag={(account) => unflagAccount.mutate(account)}
            onClearMissing={(provider, account, kind) => clearMissing.mutate({ provider, account, kind })}
            onCheck={(provider, account) => void checkAccount(provider, account)}
            onSignIn={(provider, account) => open.mutate({ provider, account, target: 'source', create: false })}
            onFix={(provider, account) => open.mutate({ provider, account, target: 'runtime', create: false })}
            onSignOut={askSignOut}
            // The same source session Sign in opens — `PROVIDERS['flow']` on
            // the gateway already points Firefox at flow.google.com, so there
            // is nothing to add there. What differs is the errand: make a
            // project, not sign in.
            onOpenFlow={(account) => open.mutate({ provider: 'flow', account, target: 'source', create: false })}
            onReopen={() => {
              if (roster.data?.session) {
                setDismissed(null);
                setSession(roster.data.session);
              }
            }}
          />
          </>
        ) : (
          <p className="px-4 py-3 text-xs text-text-dim">Reading the roster…</p>
        )}
      </section>

      {adding && spec ? (
        <CredentialDialog
          spec={spec}
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            void queryClient.invalidateQueries({ queryKey: ['credentials'] });
          }}
        />
      ) : null}

      {editing && spec ? (
        <CredentialDialog
          spec={spec}
          credential={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void queryClient.invalidateQueries({ queryKey: ['credentials'] });
            void roster.refetch();
          }}
        />
      ) : null}

      {renaming ? (
        <RenameAccountDialog
          account={
            accountById(roster.data, renaming.id) ?? {
              id: renaming.id,
              email: renaming.detected[0] ?? null,
              label: null,
              ready: false,
              started: false,
              signed_out: false,
              cooling: false,
              suspended: false,
              detail: null,
            }
          }
          suggestions={renaming.detected}
          saving={rename.isPending}
          onClose={() => setRenaming(null)}
          onSave={(label) => rename.mutate({ id: renaming.id, label })}
        />
      ) : null}

      {addingAccount ? (
        <AddAccountDialog
          roster={roster.data}
          onClose={() => setAddingAccount(false)}
          onOpen={(provider, account, create) => {
            setAddingAccount(false);
            open.mutate({ provider, account, target: 'source', create });
          }}
        />
      ) : null}

      {capturing ? (
        <CaptureInspirationDialog
          onClose={() => setCapturing(false)}
          onCapture={(index) => captureInspiration.mutate(index)}
          capturing={captureInspiration.isPending}
        />
      ) : null}

      {session ? (
        <GatewayConsole
          credentialId={credentialId}
          session={session}
          onClose={() => {
            setDismissed(session.id);
            setSession(null);
            setQueue(null);
          }}
          onFinished={(verdict) => {
            // Finished counts as dismissed too. Signing in a new account
            // restarts the gateway, and for that minute the roster still
            // reports this session — the resume above then reopened the
            // dialog on it, so Finish looked like it never closed (nova,
            // 2026-10-03: one session finished six times).
            setDismissed(session.id);
            const restart = Boolean(queue?.restart);
            setQueue(null);
            finished({ ...verdict, restart_required: verdict.restart_required || restart });
          }}
          queue={
            queue
              ? {
                  position: queue.index + 1,
                  total: queue.items.length,
                  next: queue.items[queue.index + 1]?.name ?? null,
                  onNext: (verdict) => {
                    const item = queue.items[queue.index]!;
                    if (verdict.signed_in === false) toast.error(`${item.name}: no sign-in was saved — sign it in again later.`);
                    else if (verdict.signed_in === true) toast.success(`Saved ${item.name}.`);
                    advance(verdict, false);
                  },
                  onSkip: (verdict) => {
                    toast.info(`Skipped ${queue.items[queue.index]!.name} — it stays as it was.`);
                    advance(verdict, true);
                  },
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}

type Provider = 'flow' | 'gemini' | 'youtube' | 'chatgpt' | 'qwen' | 'facebook' | 'tiktok-ads';

/**
 * Why reading the roster failed: the gateway refused the key (it is up, and
 * waiting will not help), did not answer at all (restarting, or gone), or said
 * something else. Only "did not answer" earns the restart grace period.
 */
function gatewayFault(error: unknown): 'key' | 'unreachable' | 'other' {
  const status = error instanceof ApiError ? error.status : 0;
  const text = error instanceof Error ? error.message : '';
  if (/invalid api key|invalid_api_key/i.test(text) || ((status === 401 || status === 403) && /^Gateway:/.test(text))) return 'key';
  if (status === 502 || status === 503 || status === 504 || /did not answer|ECONNREFUSED|fetch failed/i.test(text)) return 'unreachable';
  return 'other';
}

/** How long a restart is waited out before a silent roster counts as a fault again. */
const RESTART_WAIT_MS = 2 * 60_000;

/** Signed in with a Google account — no Cloudflare challenge, and no sign-in inside Playwright's browser. */
const GOOGLE_PROVIDERS: ReadonlySet<Provider> = new Set(['flow', 'gemini', 'youtube']);

/**
 * The gateway credentials themselves, here rather than under Integrations:
 * the deploy seeds the container's row, and a desktop gateway behind a tunnel
 * is the only kind anyone adds by hand. Test reads the roster the way the
 * Integrations row did; Delete is for a gateway that is gone.
 */
function GatewayList({
  gateways,
  value,
  onChange,
  onAdd,
  onEdit,
}: {
  gateways: CredentialDto[];
  value: string;
  onChange: (id: string) => void;
  onAdd: () => void;
  onEdit: (gateway: CredentialDto) => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['credentials'] });
  const test = useMutation({
    mutationFn: (id: string) => api.credentials.test(id),
    onSuccess: (result) => {
      (result.status === 'OK' ? toast.success : toast.error)(result.message);
      refresh();
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.credentials.remove(id),
    onSuccess: () => {
      toast.success('Gateway removed.');
      refresh();
    },
    onError: (error: Error) => toast.error(error.message),
  });
  return (
    <section className="panel">
      <div className="flex items-center gap-2 border-b border-line-bright/30 px-4 py-2">
        <h3 className="flex-1 font-display text-[15px] font-semibold text-text">Gateways</h3>
        <Button size="sm" icon={<Plus className="size-3" />} onClick={onAdd}>
          Add gateway
        </Button>
      </div>
      <ul className="divide-y divide-line-bright/25">
        {gateways.map((gateway) => (
          <li key={gateway.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
            <label className="flex min-w-0 flex-1 basis-56 cursor-pointer items-center gap-3">
              <input
                type="radio"
                name="gateway"
                checked={gateway.id === value}
                onChange={() => onChange(gateway.id)}
                className="accent-signal"
              />
              <span className="min-w-0">
                <span className="block text-xs text-text">{gateway.name}</span>
                <span className="block truncate text-[11px] text-text-faint">{gateway.metadata['baseUrl']}</span>
                {gateway.lastTestError ? <span className="block break-words text-[11px] text-state-failed">{gateway.lastTestError}</span> : null}
              </span>
            </label>
            <div className="flex items-center gap-1.5">
            <Button size="sm" variant="ghost" icon={<Plug className="size-3" />} onClick={() => test.mutate(gateway.id)} disabled={test.isPending}>
              Test
            </Button>
            <Button size="sm" variant="ghost" icon={<KeyRound className="size-3" />} onClick={() => onEdit(gateway)} title="Change this gateway's address or key">
              Edit
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<Trash2 className="size-3" />}
              onClick={() => {
                void (async () => {
                  // Name them. A gateway deleted here stays pinned in every
                  // saved graph; the run now falls back to the pool and says
                  // so, but the node still points at nothing until someone
                  // repoints it, and "any workflow" did not say which.
                  const using = await api.credentials
                    .usages(gateway.id)
                    .then((answer) => answer.workflows)
                    .catch(() => [] as string[]);
                  const ok = await confirm({
                    title: `Delete "${gateway.name}"?`,
                    body:
                      using.length > 0
                        ? `${using.length} automation still names it (${using.join(', ')}). ` +
                          'Those runs will use whichever gateway the scheduler assigns until the nodes are repointed.'
                        : 'No automation names it. Any node that does later will use the gateway the scheduler assigns.',
                    confirmLabel: 'Delete',
                    danger: true,
                  });
                  if (ok) remove.mutate(gateway.id);
                })();
              }}
              disabled={remove.isPending}
            >
              Delete
            </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ImportCard({ credentialId, roster }: { credentialId: string; roster: GatewayRoster | undefined }) {
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [minted, setMinted] = useState<{ command: string; expiresAt: string; since: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!minted) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [minted]);

  const mint = useMutation({
    mutationFn: () => api.gateway.importToken(credentialId),
    onSuccess: (token) => setMinted({ command: token.command, expiresAt: token.expiresAt, since: Date.now() }),
    onError: (error: Error) => toast.error(error.message),
  });

  const forget = useMutation({
    mutationFn: (accountId: string) => api.gateway.forgetAccount(credentialId, accountId),
    onSuccess: (result) => {
      toast.success(
        result.restart_required
          ? `Deleted ${result.id}. The gateway is restarting to drop it.`
          : `Deleted ${result.id}.`,
      );
      void queryClient.invalidateQueries({ queryKey: ['gateway', credentialId] });
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const secondsLeft = minted ? Math.max(0, Math.round((new Date(minted.expiresAt).getTime() - now) / 1000)) : 0;
  const imported = roster?.imported ?? [];

  return (
    <section className="panel">
      <div className="flex items-start gap-3 border-b border-line-bright/30 px-4 py-3">
        <span className="mt-0.5 rounded-lg border border-line-bright/50 bg-ink p-1.5 text-text-dim">
          <Download className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-display text-[15px] font-semibold text-text">Import sessions from this computer</h3>
          <p className="mt-0.5 text-xs text-text-dim">
            Run one line on the machine whose Firefox is signed in to Flow, Gemini, ChatGPT, Qwen, Facebook or TikTok
            Ads. One Google sign-in carries Flow, Gemini and YouTube Studio together — no separate YouTube login
            needed. It sends a copy of those sites&apos; cookies and nothing else — no history, no passwords, no other
            site — under a link that works once and expires in fifteen minutes.
          </p>
        </div>
        <Button size="sm" icon={<KeyRound className="size-3" />} onClick={() => mint.mutate()} disabled={mint.isPending}>
          {minted ? 'New link' : 'Make a link'}
        </Button>
      </div>
      {minted ? (
        <div className="px-4 py-3">
          <CopyBlock value={minted.command} />
          <p className="mt-2 text-[11px] text-text-faint">
            {secondsLeft > 0 ? `Expires in ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}.` : 'Expired — make a new link.'}{' '}
            The command prints what it found and the gateway&apos;s verdict; a new account restarts the gateway to load it.
          </p>
        </div>
      ) : null}
      {imported.length > 0 ? (
        <ul className="divide-y divide-line-bright/25 border-t border-line-bright/30">
          {imported.map((profile) => (
            <li key={profile.id} className="flex items-center gap-2 px-4 py-2 text-[11px]">
              <span className="truncate text-text">{profile.email ?? profile.id}</span>
              {profile.email ? <span className="truncate text-text-faint" title={profile.id}>{profile.id}</span> : null}
              <span className="text-text-faint">{profile.providers.join(', ') || 'no sign-in recognised'}</span>
              <span className="flex-1" />
              {profile.pending.length > 0 ? (
                <span className="text-state-queued">loads on restart ({profile.pending.join(', ')})</span>
              ) : (
                <span className="text-state-completed">loaded</span>
              )}
              <button
                type="button"
                disabled={forget.isPending}
                onClick={async () => {
                  const ok = await confirm({
                    title: `Delete the profile "${profile.email ?? profile.id}"?`,
                    body:
                      `This deletes the Firefox profile ${profile.id} from the server — its cookies and its session, not just this row. ` +
                      (profile.providers.length > 0
                        ? `${profile.providers.join(', ')} lose that account, and to get it back you would sign in or import it again. `
                        : 'No provider recognised a sign-in in it, so nothing loses an account. ') +
                      'It cannot be undone.',
                    confirmLabel: 'Delete',
                    danger: true,
                  });
                  if (ok) forget.mutate(profile.id);
                }}
                className="shrink-0 text-text-faint transition-colors hover:text-state-failed"
                title="Delete this profile from the server — its cookies go with it"
                aria-label={`Delete the profile ${profile.id}`}
              >
                <Trash2 className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {roster?.restart_required ? (
        <p className="border-t border-line-bright/30 px-4 py-2 text-xs text-state-queued">
          <RefreshCw className="mr-1 inline size-3" />
          The gateway is restarting to load the new account…
        </p>
      ) : null}
    </section>
  );
}

/**
 * Naming an account.
 *
 * The id is the profile *directory* (ADR 0033) and can never change —
 * renaming it would break every pool state and the import's
 * `same_account_as` — so this is a display name stored beside the address
 * detected from the jar. It is offered right after a sign-in because that is
 * the moment the operator knows which account they just used, and the
 * detected address is only a suggestion: a profile that holds two Google
 * logins reports the one Google calls default, which may not be the one they
 * meant.
 */
/** One account from the roster, whichever provider lists it. */
function accountById(roster: GatewayRoster | undefined, id: string): GatewayAccount | null {
  if (!roster) return null;
  for (const provider of Object.values(roster.providers)) {
    const found = provider.accounts.find((account) => account.id === id);
    if (found) return found;
  }
  return null;
}

function RenameAccountDialog({
  account,
  suggestions,
  onClose,
  onSave,
  saving,
}: {
  account: GatewayAccount;
  suggestions: string[];
  onClose: () => void;
  onSave: (label: string) => void;
  saving: boolean;
}) {
  const [label, setLabel] = useState(account.label ?? account.email ?? '');
  return (
    <Modal
      open
      onClose={onClose}
      title="Name this account"
      subtitle={account.id}
      size="sm"
      footer={
        <div className="flex w-full justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => onSave(label.trim())}>
            Save
          </Button>
        </div>
      }
    >
      <div className="space-y-3 px-5 py-5">
        <input
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder={account.email ?? 'Work Google'}
          className="w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
        />
        <p className="text-[11px] text-text-dim">
          Shown instead of the address everywhere this account appears. Empty restores the detected
          one. The directory name <code className="font-code">{account.id}</code> never changes —
          logs and job events use it.
        </p>
        {suggestions.length > 1 ? (
          <p className="text-[11px] text-state-failed">
            This profile holds {suggestions.length} Google accounts ({suggestions.join(', ')}). Everything
            reading it follows {suggestions[0]}.
          </p>
        ) : null}
        {suggestions.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {suggestions.map((email) => (
              <Button key={email} size="sm" variant="ghost" onClick={() => setLabel(email)}>
                {email}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

/**
 * Capture one inspiration template by its grid position — not a live view
 * of the noVNC session, which is a separate browser process. The operator
 * counts the card (left to right, top to bottom in "Ready-to-use
 * templates") while browsing with "Browse Inspiration", then types that
 * number here.
 */
function CaptureInspirationDialog({
  onClose,
  onCapture,
  capturing,
}: {
  onClose: () => void;
  onCapture: (index: number) => void;
  capturing: boolean;
}) {
  const [index, setIndex] = useState(0);
  return (
    <Modal
      open
      onClose={onClose}
      title="Capture a template"
      subtitle="Count the card's position while browsing with Browse Inspiration — 0 is the first card, left to right, top to bottom."
      size="sm"
      footer={
        <div className="flex w-full justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={onClose} disabled={capturing}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" disabled={capturing} onClick={() => onCapture(index)}>
            {capturing ? 'Capturing…' : 'Capture'}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 px-5 py-5">
        <label className="block">
          <div className="eyebrow mb-1">Card position</div>
          <input
            type="number"
            min={0}
            value={index}
            onChange={(event) => setIndex(Math.max(0, Number(event.target.value) || 0))}
            className="w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text focus:border-signal focus:outline-none"
          />
        </label>
        <p className="text-[11px] text-text-dim">
          Opens the inspiration/templates tab in its own browser, clicks that card, and saves its Industry, Use
          cases, Description, ready-made Prompt, and example clip (to Files, as a reference) —
          <code className="font-code"> tiktok-ads:inspiration</code> remembers the text for later prompts.
        </p>
      </div>
    </Modal>
  );
}

/**
 * A new account without another computer: name a profile, sign in to it in
 * the gateway's own browser. The gateway creates the directory on the first
 * open and restarts itself once the login is there, so the lab manages its
 * own roster from this page alone.
 */
function AddAccountDialog({
  roster,
  onClose,
  onOpen,
}: {
  roster: GatewayRoster | undefined;
  onClose: () => void;
  onOpen: (provider: Provider, account: string, create: boolean) => void;
}) {
  const taken = new Set([
    ...(roster ? Object.values(roster.providers).flatMap((provider) => provider.accounts.map((account) => account.id)) : []),
    ...(roster?.imported.map((profile) => profile.id) ?? []),
  ]);
  // The next free `profile-N`, the shape the exporter gives a desktop profile.
  let n = 1;
  while (taken.has(`profile-${n}`)) n += 1;
  const [provider, setProvider] = useState<Provider>('gemini');
  const [name, setName] = useState(`profile-${n}`);
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  // ChatGPT and Qwen both offer "Continue with Google", so a profile that
  // already holds a Google login makes their sign-in one click — and keeps
  // one person's accounts in one jar instead of a profile per provider.
  const canReuse = provider === 'chatgpt' || provider === 'qwen';
  const [where, setWhere] = useState<'new' | 'existing'>('new');
  const reusing = canReuse && where === 'existing';
  const profiles = profilesForProvider(roster, provider);
  const [picked, setPicked] = useState<string | null>(null);
  const pick = profiles.find((profile) => profile.id === picked && !profile.has) ?? null;
  const valid = reusing ? pick !== null : /^[a-z0-9][a-z0-9-]*$/.test(slug) && !taken.has(slug);
  const kinds: { value: Provider; label: string; note: string }[] = [
    { value: 'gemini', label: 'Google', note: 'one login serves Flow and Gemini' },
    { value: 'chatgpt', label: 'ChatGPT', note: 'chatgpt.com' },
    { value: 'qwen', label: 'Qwen', note: 'chat.qwen.ai' },
  ];
  return (
    <Modal
      open
      onClose={onClose}
      title="Add an account"
      subtitle="A browser opens on the gateway; sign in there, then press Finish. The gateway restarts once to load it."
      footer={
        <div className="flex w-full justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" icon={<LogIn className="size-3" />} disabled={!valid} onClick={() => (reusing && pick ? onOpen(provider, pick.id, false) : onOpen(provider, slug, true))}>
            Open sign-in
          </Button>
        </div>
      }
    >
      <div className="space-y-5 px-5 py-5">
        <div>
          <div className="eyebrow mb-2">Sign in to</div>
          <div className="flex gap-2">
            {kinds.map((kind) => (
              <button
                key={kind.value}
                type="button"
                onClick={() => setProvider(kind.value)}
                className={`flex-1 rounded-md border px-3.5 py-3 text-left transition-colors ${provider === kind.value ? 'border-signal bg-signal/10' : 'border-line hover:border-text-faint'}`}
              >
                <div className="text-sm text-text">{kind.label}</div>
                <div className="text-[11px] text-text-faint">{kind.note}</div>
              </button>
            ))}
          </div>
        </div>
        {canReuse ? (
          <div>
            <div className="eyebrow mb-2">Into</div>
            <div className="flex gap-2">
              {(
                [
                  { value: 'new', label: 'New profile', note: 'an empty browser of its own' },
                  { value: 'existing', label: 'Existing profile', note: 'one already signed in to Google — one click' },
                ] as const
              ).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setWhere(option.value)}
                  className={`flex-1 rounded-md border px-3.5 py-2.5 text-left transition-colors ${where === option.value ? 'border-signal bg-signal/10' : 'border-line hover:border-text-faint'}`}
                >
                  <div className="text-sm text-text">{option.label}</div>
                  <div className="text-[11px] text-text-faint">{option.note}</div>
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {reusing ? (
          <div>
            <div className="eyebrow mb-2">Profile</div>
            {profiles.length === 0 ? (
              <p className="text-xs text-text-dim">No profile yet — add a Google account first, or use a new profile.</p>
            ) : (
              <ul className="max-h-64 divide-y divide-line-bright/25 overflow-y-auto rounded-2xl border border-line-bright/50">
                {profiles.map((profile) => (
                  <li key={profile.id}>
                    <button
                      type="button"
                      disabled={profile.has}
                      onClick={() => setPicked(profile.id)}
                      className={`flex w-full items-center gap-3 px-3 py-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${picked === profile.id ? 'bg-signal/10' : 'hover:bg-ink/40'}`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-text">{profile.label ?? profile.email ?? profile.id}</span>
                        <span className="block truncate text-[10px] text-text-faint">{profile.id}</span>
                      </span>
                      <span className="shrink-0 text-[11px] text-text-faint">
                        {profile.has ? 'already signed in' : profile.google ? 'has Google' : ''}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-[11px] text-text-faint">
              On {provider === 'chatgpt' ? 'chatgpt.com' : 'chat.qwen.ai'}, choose Continue with Google — the profile is already signed in.
            </p>
          </div>
        ) : (
        <label className="block">
          <div className="eyebrow mb-1">Profile name</div>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            className="w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text focus:border-signal focus:outline-none"
            spellCheck={false}
          />
          <p className="mt-1 text-[11px] text-text-faint">
            {taken.has(slug) ? 'That name is already an account.' : 'Lower-case letters, digits and dashes. The address is read from the login afterwards, so any name will do.'}
          </p>
        </label>
        )}
      </div>
    </Modal>
  );
}

/**
 * What each problem looks like on a row, and which button it earns.
 *
 * One button for every problem is what made *Sign in* permanent: 14 Flow
 * accounts have no Flow project, which no login fixes, so the row asked
 * forever for the one thing that could not help. `accountProblemOf` lives in
 * `shared` because the dashboard has nowhere to test it.
 */
const PROBLEMS: Record<AccountProblem, { label: string; tone: string; fix: 'sign-in' | 'open-flow' | 'none' }> = {
  ok: { label: 'ready', tone: 'text-state-completed', fix: 'none' },
  busy: { label: 'browser open', tone: 'text-state-running', fix: 'none' },
  cooling: { label: 'cooling', tone: 'text-state-queued', fix: 'none' },
  signed_out: { label: 'signed out', tone: 'text-state-failed', fix: 'sign-in' },
  no_project: { label: 'no Flow project', tone: 'text-state-queued', fix: 'open-flow' },
  page: { label: 'would not load', tone: 'text-state-failed', fix: 'none' },
  error: { label: 'not ready', tone: 'text-state-failed', fix: 'none' },
  unchecked: { label: 'not checked', tone: 'text-text-dim', fix: 'none' },
};

/** A shared standing in this table's terms. */
function standingSpec(row: AccountStatusRow): { label: string; tone: string; fix: 'sign-in' | 'open-flow' | 'none' } {
  switch (row.state) {
    case 'flagged':
      return { label: row.until ? `flagged until ${new Date(row.until).toLocaleString()}` : 'flagged', tone: 'text-state-failed', fix: 'open-flow' };
    case 'signed_out':
      return PROBLEMS.signed_out;
    case 'cooling':
      return PROBLEMS.cooling;
    case 'busy':
      return PROBLEMS.busy;
    case 'problem':
      return row.fix === 'open_flow' ? PROBLEMS.no_project : row.fix === 'sign_in' ? PROBLEMS.signed_out : PROBLEMS.page;
    default:
      return PROBLEMS.ok;
  }
}

/**
 * How far the verification pass has got, and what it changed.
 *
 * Shown because the pass is minutes long: without it, pressing Refresh looks
 * like nothing happening, which is what the old cached Refresh actually did.
 */
function VerifyProgress({ pass }: { pass: VerifyPass }) {
  const bad = pass.results.filter((row) => row.verdict !== 'ok' && row.verdict !== 'busy' && row.verdict !== 'unverified');
  return (
    <div className="border-b border-line-bright/30 px-4 py-2">
      <p className="flex items-center gap-2 text-xs text-text-dim">
        {pass.finished ? (
          <Check className="size-3 text-state-completed" />
        ) : (
          <RefreshCw className="size-3 animate-spin text-state-running" />
        )}
        {pass.finished ? 'Checked' : 'Checking'} {pass.done} of {pass.total} account
        {pass.total === 1 ? '' : 's'}
        {pass.running ? <span className="text-text-faint">· {pass.running}</span> : null}
        {pass.done > 0 ? (
          <span className={bad.length > 0 ? 'text-state-failed' : 'text-state-completed'}>
            · {bad.length} need{bad.length === 1 ? 's' : ''} a person
          </span>
        ) : null}
      </p>
      {!pass.finished ? (
        <p className="mt-0.5 text-[11px] text-text-faint">
          Each browser account is a real page load, so this takes a few minutes. An account serving a
          job is skipped, not interrupted.
        </p>
      ) : null}
    </div>
  );
}

/** "all 19 accounts signed in", or how many need someone — the section's one-line verdict. */
function AttentionNote({ roster, status, credentialId }: { roster: GatewayRoster; status: AccountStatus | undefined; credentialId: string | null | undefined }) {
  const accounts = Object.values(roster.providers).flatMap((provider) => provider.accounts);
  if (accounts.length === 0) return null;
  // The shared status when it has answered — the same count the Overview and
  // the phone show — else the roster's own reading.
  const rows = status?.rows.filter((row) => row.credentialId === credentialId);
  const needing = rows ? rows.filter((row) => row.state === 'signed_out' || row.state === 'flagged' || row.state === 'problem').length : accounts.filter(accountNeedsPerson).length;
  return (
    <span className={`text-[11px] ${needing > 0 ? 'text-state-failed' : 'text-text-faint'}`}>
      {needing > 0 ? `${needing} need${needing === 1 ? 's' : ''} you` : `all ${accounts.length} signed in`}
    </span>
  );
}

function Roster({
  roster,
  manage,
  busy,
  onSignIn,
  onFix,
  onSignOut,
  onOpenFlow,
  onRename,
  onReopen,
  checks,
  checking,
  status,
  credentialId,
  onUnflag,
  onClearMissing,
  onCheck,
}: {
  roster: GatewayRoster;
  manage: boolean;
  busy: boolean;
  checks: Record<string, GatewayAccountCheck | { error: string }>;
  checking: ReadonlySet<string>;
  status: AccountStatus | undefined;
  credentialId: string | null | undefined;
  onUnflag: (account: string) => void;
  onClearMissing: (provider: Provider, account: string, kind: string) => void;
  onCheck: (provider: Provider, account: string) => void;
  onSignIn: (provider: Provider, account: string) => void;
  onFix: (provider: Provider, account: string) => void;
  onSignOut: (provider: Provider, account: string) => void;
  onOpenFlow: (account: string) => void;
  onRename: (account: GatewayAccount) => void;
  onReopen: () => void;
}) {
  const entries = Object.entries(roster.providers) as [Provider, GatewayRoster['providers'][string]][];
  const total = entries.reduce((count, [, provider]) => count + provider.accounts.length, 0);
  return (
    <div>
      {roster.session ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-line-bright/30 px-4 py-2 text-xs text-state-running">
          <Monitor className="size-3 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">
            A browser is open for {roster.session.provider} · {roster.session.account} — {Math.floor(roster.session.seconds_left / 60)} min left.
          </span>
          <Button size="sm" onClick={onReopen}>
            Reopen
          </Button>
        </div>
      ) : null}
      {total === 0 ? (
        <div className="space-y-2 px-4 py-4 text-xs text-text-dim">
          <p>No accounts yet. Import sessions above, or sign in to a new profile:</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" icon={<LogIn className="size-3" />} disabled={busy} onClick={() => onSignIn('gemini', 'default')}>
              Google (Flow, Gemini, YouTube)
            </Button>
            <Button size="sm" icon={<LogIn className="size-3" />} disabled={busy} onClick={() => onSignIn('chatgpt', 'default')}>
              ChatGPT
            </Button>
          </div>
        </div>
      ) : null}
      {entries.map(([slug, provider]) => {
        const needing = provider.accounts.filter((account) => {
          const row = standingOf(status, credentialId, slug, account.id);
          return row ? row.state === 'signed_out' || row.state === 'flagged' || row.state === 'problem' : accountNeedsPerson(account);
        }).length;
        return (
        <div key={slug}>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-y border-line-bright/20 bg-ink/40 px-4 py-1.5 text-[11px]">
            <span className="font-medium text-text">{provider.label}</span>
            <span className="tabular-nums text-text-faint">
              {provider.accounts.length === 0 ? 'no account yet' : `${provider.accounts.length} account${provider.accounts.length === 1 ? '' : 's'}`}
            </span>
            {needing > 0 ? <span className="text-state-failed">· {needing} need{needing === 1 ? 's' : ''} you</span> : null}
            {!provider.loaded ? <span className="text-text-faint">· wrapper not started</span> : null}
          </div>
          {provider.accounts.length === 0 ? null : (
            <ul className="divide-y divide-line-bright/25">
              {provider.accounts.map((account) => (
                <AccountRow
                  key={account.id}
                  provider={slug}
                  runtime={provider.runtime}
                  account={account}
                  manage={manage}
                  busy={busy}
                  onSignIn={onSignIn}
                  onFix={onFix}
                  onSignOut={onSignOut}
                  onOpenFlow={onOpenFlow}
                  onRename={onRename}
                  check={checks[`${slug}/${account.id}`]}
                  checking={checking.has(`${slug}/${account.id}`)}
                  standing={standingOf(status, credentialId, slug, account.id)}
                  onUnflag={onUnflag}
                  onClearMissing={onClearMissing}
                  onCheck={onCheck}
                />
              ))}
            </ul>
          )}
        </div>
        );
      })}
    </div>
  );
}

function AccountRow({
  provider,
  runtime,
  account,
  manage,
  busy,
  onSignIn,
  onFix,
  onSignOut,
  onOpenFlow,
  onRename,
  check,
  checking,
  standing,
  onUnflag,
  onClearMissing,
  onCheck,
}: {
  provider: Provider;
  runtime: boolean;
  account: GatewayAccount;
  standing: AccountStatusRow | undefined;
  onUnflag: (account: string) => void;
  onClearMissing: (provider: Provider, account: string, kind: string) => void;
  manage: boolean;
  busy: boolean;
  check: GatewayAccountCheck | { error: string } | undefined;
  checking: boolean;
  onCheck: (provider: Provider, account: string) => void;
  onSignIn: (provider: Provider, account: string) => void;
  onFix: (provider: Provider, account: string) => void;
  onSignOut: (provider: Provider, account: string) => void;
  onOpenFlow: (account: string) => void;
  onRename: (account: GatewayAccount) => void;
}) {
  // Nineteen accounts times three providers is a wall of buttons when one row
  // needs a person. The buttons appear where they are needed; Manage shows
  // them everywhere for a deliberate re-login.
  const problem = accountProblemOf(account);
  // The shared standing wins: it knows Flow's flags and the checks (a Finish,
  // an Unflag), which the roster alone does not — the phone reads the same.
  const flagged = standing?.state === 'flagged';
  const showButtons = manage || (standing ? standing.state === 'signed_out' || standing.state === 'problem' || flagged : accountNeedsPerson(account));
  // A verdict the gateway learns before this table does must not take the page down.
  const base = standing ? standingSpec(standing) : (PROBLEMS[problem] ?? PROBLEMS.error);
  // "ready" only when a real check passed in the last day; otherwise say what
  // is known — the roster alone never contacts a provider (2026-10-17).
  const spec =
    standing && standing.state === 'ready' && !standing.verified
      ? { ...base, label: standing.checkedAt ? `not checked since ${new Date(standing.checkedAt).toLocaleDateString()}` : 'not checked', tone: 'text-text-dim' }
      : base;
  const state =
    !standing && problem === 'ok' && !account.started ? { ...spec, label: 'has session' } : spec;
  // Google's accounts (Flow, Gemini) have no Cloudflare challenge to clear, and
  // Google refuses to sign in inside the runtime profile's Playwright build
  // ("this browser or app may not be secure") — so Fix challenge only ever
  // showed them an error. For them a page that would not load is fixed the
  // one way Google accepts: Sign in, in the source profile's stock Firefox.
  const google = GOOGLE_PROVIDERS.has(provider);
  const fixChallenge = runtime && !google;
  // On every row, always (operator, 2026-10-17): a row's status can be wrong —
  // a never-checked one read "ready" over an expired session — and a re-login
  // must never wait for the status to agree it is needed.
  const signIn = true;
  const needsYou = standing ? standing.state === 'signed_out' || standing.state === 'problem' || flagged : accountNeedsPerson(account);
  const name = account.label ?? account.email ?? account.id;
  const fine = state.label === 'ready' || state.label === 'has session';
  const providerName = GATEWAY_PROVIDER_LABEL[provider] ?? provider;
  return (
    <li className="grid gap-x-4 gap-y-2.5 px-4 py-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
      <div className="flex min-w-0 gap-3">
        {account.photo ? (
          // The Google account's own photo: a plain <img>, it is Google's CDN, not an artifact.
          <img src={account.photo} alt="" className="mt-0.5 size-8 shrink-0 rounded-full" referrerPolicy="no-referrer" />
        ) : (
          <span aria-hidden className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-ink/60 text-xs font-medium uppercase text-text-dim">
            {name.slice(0, 1)}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {/* The operator's own name when they gave one, else the address
                detected from the jar; the directory slug stays visible because
                that is what every log, error and job event still calls it. */}
            <span className="truncate text-[13px] font-medium text-text">{name}</span>
            <button
              type="button"
              onClick={() => onRename(account)}
              className="shrink-0 rounded p-0.5 text-text-faint transition-colors hover:text-text focus-visible:outline-2 focus-visible:outline-signal"
              title="Name this account"
              aria-label={`Name ${name}`}
            >
              <Pencil className="size-3" />
            </button>
          </div>
          {account.email || account.label ? (
            <p className="truncate text-[11px] text-text-faint" title={account.id}>
              {account.label && account.email && account.label !== account.email ? `${account.email} · ` : ''}
              {account.id}
            </p>
          ) : null}
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className={`inline-flex items-center gap-1.5 rounded-full border border-current/30 px-2 py-0.5 text-[11px] ${state.tone}`}>
              {fine ? <Check className="size-3" aria-hidden /> : <span aria-hidden className="size-1.5 rounded-full bg-current" />}
              {state.label}
            </span>
            {(account.missing ?? []).map((gap) => (
              <MissingChip key={gap.kind} gap={gap} onClear={() => onClearMissing(provider, account.id, gap.kind)} />
            ))}
          </div>
          {flagged && standing ? (
            <p className="mt-1 line-clamp-2 max-w-[70ch] break-words text-[11px] text-state-failed" title={standing.note}>{standing.note}</p>
          ) : account.detail ? (
            <p className="mt-1 line-clamp-2 max-w-[70ch] break-words text-[11px] text-text-dim" title={account.detail}>{account.detail}</p>
          ) : null}
          {standing?.recoveryNote ? (
            <p className="mt-0.5 line-clamp-2 max-w-[70ch] break-words text-[11px] text-text-dim" title={standing.recoveryNote}>{standing.recoveryNote}</p>
          ) : null}
          {check ? <CheckNote check={check} /> : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 pl-11 md:justify-end md:pl-0">
        {/* On every row, always (operator, 2026-10-17): a row's status can be
            wrong, and a re-login must never wait for it to agree. Primary when
            the row needs a person. */}
        {signIn ? (
          <Button size="sm" variant={needsYou ? 'primary' : 'default'} icon={<LogIn className="size-3" />} disabled={busy} onClick={() => onSignIn(provider, account.id)} title="Open the source profile in the gateway's browser and sign in">
            Sign in
          </Button>
        ) : null}
        {spec.fix === 'open-flow' ? (
          <Button
            size="sm"
            icon={<ExternalLink className="size-3" />}
            disabled={busy}
            onClick={() => onOpenFlow(account.id)}
            title="Open flow.google.com in this profile's own browser — make a project there and the account joins the roster"
          >
            Open Flow
          </Button>
        ) : null}
        {flagged ? (
          <Button size="sm" icon={<ShieldAlert className="size-3" />} onClick={() => onUnflag(account.id)} title="Put it back in rotation now — after Open Flow shows the account works">
            Unflag
          </Button>
        ) : null}
        {/* Always offered: one read-only probe, and what turns a row green
            the minute after Sign in → Finish, not at tonight's check. */}
        <Button
          size="sm"
          variant="ghost"
          icon={<RefreshCw className={`size-3 ${checking ? 'animate-spin' : ''}`} />}
          disabled={checking}
          onClick={() => onCheck(provider, account.id)}
          title="Try this account now — one page load, never renews the session"
        >
          {checking ? 'Checking' : 'Check now'}
        </Button>
        {showButtons && fixChallenge ? (
          provider === 'tiktok-ads' ? (
            <Button
              size="sm"
              icon={<Monitor className="size-3" />}
              disabled={busy || !account.runtime_dir}
              onClick={() => onFix(provider, account.id)}
              title="Open the inspiration/templates tab live — browse it yourself and use Save this one to capture a template you picked"
            >
              Browse Inspiration
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              icon={<ShieldAlert className="size-3" />}
              disabled={busy || !account.runtime_dir}
              onClick={() => onFix(provider, account.id)}
              title="Open this account's own profile to clear a challenge"
            >
              Fix challenge
            </Button>
          )
        ) : null}
        {standing?.recoverable ? <AccountAutoSelect row={standing} /> : null}
        <Button
          size="sm"
          variant="ghost"
          icon={<LogOut className="size-3" />}
          disabled={busy}
          onClick={() => onSignOut(provider, account.id)}
          aria-label={`Remove ${name} from ${providerName}`}
          title={`Remove this account from ${providerName} only — its sign-in there goes; the profile and its other providers stay`}
        >
          Remove
        </Button>
      </div>
    </li>
  );
}

const MISSING_ICON: Record<string, typeof ImageOff> = { image: ImageOff, music: VolumeX, video: VideoOff };

/**
 * Something this account cannot make — its image or music tool did not run
 * (not 18+ verified, or not eligible). A fix for later: the gateway keeps it
 * until the account makes one, and ✓ clears it once a person has fixed it.
 */
function MissingChip({ gap, onClear }: { gap: AccountMissing; onClear: () => void }) {
  const Icon = MISSING_ICON[gap.kind] ?? AlertTriangle;
  const since = new Date(gap.since);
  const title = `Cannot make ${gap.kind} since ${since.toLocaleString()}.${gap.detail ? `\n${gap.detail}` : ''}\nUsually the Google account is not verified 18+ or not eligible — fix it in the account, then press ✓.`;
  return (
    <span className="flex shrink-0 items-center gap-1 rounded-lg border border-state-queued/40 px-1 text-[10px] text-state-queued" title={title}>
      <Icon className="size-3" aria-hidden />
      no {gap.kind}
      <button type="button" onClick={onClear} className="text-text-faint transition-colors hover:text-text" title={`I fixed it — it can make ${gap.kind} again`} aria-label={`Mark as able to make ${gap.kind}`}>
        <Check className="size-3" />
      </button>
    </span>
  );
}

/** What Check now found, under the row it was pressed on. */
function CheckNote({ check }: { check: GatewayAccountCheck | { error: string } }) {
  if ('error' in check) return <p className="mt-1 line-clamp-2 break-words text-[11px] text-state-failed" title={check.error}>{check.error}</p>;
  const fine = check.verdict === 'ok' || check.verdict === 'signed_in';
  const words: Record<string, string> = {
    ok: 'works',
    signed_in: 'signed in',
    signed_out: 'signed out — sign in again',
    no_project: 'no Flow project',
    page: 'the page would not load',
    busy: 'busy right now — a browser is open or a job is running',
    unverified: 'cannot be probed',
  };
  return (
    <p className={`mt-1 line-clamp-2 break-words text-[11px] ${fine ? 'text-state-completed' : 'text-state-failed'}`} title={check.detail ?? undefined}>
      Checked {new Date(check.checkedAt).toLocaleTimeString()}: {words[check.verdict] ?? check.verdict}
      {check.detail && !fine ? ` · ${check.detail}` : ''}
    </p>
  );
}

/**
 * The automatic checks (docs/account-recovery.md): an account that looks wrong
 * is re-checked between renders, per provider, and the nightly check reads
 * every account. The phone's Accounts screen carries the same switches.
 */
function AutoChecksBar() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const settings = useQuery({ queryKey: ['settings', 'lab'], queryFn: () => api.settings.lab.get() });
  const checks = useQuery({ queryKey: ['gateway', 'account-checks'], queryFn: () => api.gateway.accountChecks(), refetchInterval: 5 * 60_000 });
  const save = useMutation({
    mutationFn: ({ provider, on }: { provider: string; on: boolean }) =>
      api.settings.lab.update({ recovery: { auto: { ...(settings.data?.recovery.auto ?? {}), [provider]: on } } } as LabSettingsUpdate),
    onSuccess: (next) => {
      queryClient.setQueryData(['settings', 'lab'], next);
      refreshAccounts(queryClient);
    },
    onError: (error: Error) => toast.error(`Could not save the switch: ${error.message}`),
  });
  const recovery = settings.data?.recovery;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line-bright/30 px-4 py-2 text-xs">
      <span className="text-text-dim" title="An account that looks wrong is re-checked between renders. Signing in stays with you.">
        Automatic checks
      </span>
      {RECOVERABLE_PROVIDERS.map((provider) => {
        const on = recovery ? autoFor(recovery, provider, undefined) : true;
        return (
          <label key={provider} className="flex cursor-pointer items-center gap-1.5 text-text">
            <input
              type="checkbox"
              checked={on}
              disabled={!recovery || save.isPending}
              onChange={(event) => save.mutate({ provider, on: event.target.checked })}
              className="accent-signal"
            />
            {GATEWAY_PROVIDER_LABEL[provider] ?? provider}
          </label>
        );
      })}
      <span className="basis-full text-[11px] text-text-faint sm:ml-auto sm:basis-auto">
        {checks.data?.lastRunAt ? `Night check ran ${new Date(checks.data.lastRunAt).toLocaleString()}` : 'The night check has not run yet'}
      </span>
    </div>
  );
}

/** One account's own Auto switch: follow its provider, always, or never. */
function AccountAutoSelect({ row }: { row: AccountStatusRow }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: (auto: boolean | null) => api.gateway.setRecoveryAuto(row.credentialId, row.account, row.provider, auto),
    onSettled: () => refreshAccounts(queryClient),
    onError: (error: Error) => toast.error(`Could not save the switch: ${error.message}`),
  });
  const value = row.autoOverride === true ? 'on' : row.autoOverride === false ? 'off' : 'default';
  return (
    <select
      value={value}
      disabled={save.isPending}
      onChange={(event) => save.mutate(event.target.value === 'on' ? true : event.target.value === 'off' ? false : null)}
      title="Automatic checks for this account"
      aria-label="Automatic checks for this account"
      className="shrink-0 rounded-xl border border-line-bright/50 bg-panel px-1.5 py-1 text-[11px] text-text-dim focus:border-signal focus:outline-none"
    >
      <option value="default">Auto: follow provider</option>
      <option value="on">Auto: always</option>
      <option value="off">Auto: never</option>
    </select>
  );
}
