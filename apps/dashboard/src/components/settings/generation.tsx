'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ExternalLink, Flag, ShieldCheck } from 'lucide-react';
import { DEFAULT_GENERATION_SETTINGS, type GatewaySession, type GenerationSettings, type LabSettings } from '@homelab/shared';
import { api, type FlowAccountLimit } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm';
import { GatewayConsole } from '@/components/browser-console';

/**
 * Settings → Generation (docs/flow-accounts.md). Flow runs without limits
 * (operator, 2026-10-31): no caps, gaps, quiet hours or render limits. An
 * account is used until Flow itself says it is out of credits, at its limit,
 * or "unusual activity". What is left to set is the nightly account check;
 * below it, the Flow accounts as the gateway sees them.
 */
export function GenerationPanel() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['lab-settings'], queryFn: () => api.settings.lab.get() });
  const [draft, setDraft] = useState<GenerationSettings | null>(null);
  useEffect(() => {
    if (settings.data && !draft) setDraft(settings.data.generation ?? DEFAULT_GENERATION_SETTINGS);
  }, [settings.data, draft]);

  const gateway = useQuery({ queryKey: ['gateway', 'default'], queryFn: api.gateway.defaultCredential });
  const credentialId = gateway.data?.credentialId ?? null;
  const limits = useQuery({
    queryKey: ['gateway', credentialId, 'flow-limits'],
    queryFn: () => api.gateway.flowLimits(credentialId!),
    enabled: Boolean(credentialId),
    refetchInterval: 60_000,
  });

  const save = useMutation({
    mutationFn: (next: GenerationSettings) => api.settings.lab.update({ generation: next }),
    onSuccess: (saved: LabSettings) => {
      queryClient.setQueryData(['lab-settings'], saved);
      setDraft(saved.generation);
      toast.success('Saved.');
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not save.'),
  });

  if (!draft) return <p className="text-xs text-text-faint">Loading…</p>;
  const set = <K extends keyof GenerationSettings>(key: K, value: GenerationSettings[K]) => setDraft({ ...draft, [key]: value });
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings.data?.generation);

  return (
    <div className="space-y-4">
      <section className="panel space-y-3 p-4">
        <header className="space-y-1">
          <h2 className="font-display text-[15px] font-semibold text-text">Flow</h2>
          <p className="max-w-[65ch] text-xs text-text-dim">
            No limits: every account takes the next clip as soon as its last one is done, one account at a time until Flow says it is out of
            credits or at its limit, then the next. An account Flow answers &ldquo;unusual activity&rdquo; is set aside until you clear it below.
          </p>
        </header>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line-bright/30 pt-3">
          <label className="flex flex-wrap items-center gap-2 text-xs text-text-dim">
            <input type="checkbox" checked={draft.accountCheckEnabled} onChange={(e) => set('accountCheckEnabled', e.target.checked)} className="accent-[var(--color-signal)]" />
            Check every account each night at
            <HourSelect value={draft.accountCheckHour} onChange={(v) => set('accountCheckHour', v)} />
            <span className="text-text-faint">{draft.timeZone}</span>
            and tell the phone about any problem
          </label>
          <Button variant="primary" disabled={!dirty || save.isPending} onClick={() => save.mutate(draft)}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </section>

      <FlowAccounts credentialId={credentialId} accounts={limits.data?.accounts ?? null} loading={limits.isLoading} onChanged={() => void limits.refetch()} />
    </div>
  );
}

function HourSelect({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(Number(e.target.value))} className="rounded-xl border border-line-bright/50 bg-ink px-1.5 py-1 text-xs text-text">
      {Array.from({ length: 24 }, (_, h) => (
        <option key={h} value={h}>
          {String(h).padStart(2, '0')}:00
        </option>
      ))}
    </select>
  );
}

/** The Flow roster as the gateway's budget sees it — with the flagged ones first, and a way to clear a flag. */
function FlowAccounts({ credentialId, accounts, loading, onChanged }: { credentialId: string | null; accounts: FlowAccountLimit[] | null; loading: boolean; onChanged: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const unflag = useMutation({
    mutationFn: (id: string) => api.gateway.unflag(credentialId!, id),
    onSuccess: () => {
      toast.success('Back in rotation.');
      onChanged();
    },
    onError: (error: Error) => toast.error(error.message),
  });
  // Recovery is a person using Flow: open flow.google.com in the account's
  // own profile (the gateway's source Firefox), make one clip, Finish — then
  // Unflag. The same session Settings → Gateway opens, borrowed here.
  const [session, setSession] = useState<GatewaySession | null>(null);
  const openFlow = useMutation({
    mutationFn: async (account: string) => {
      const current = (await api.gateway.currentSession(credentialId!)).session;
      if (current) await api.gateway.finishSession(credentialId!, current.id).catch(() => undefined);
      return api.gateway.openSession(credentialId!, { provider: 'flow', account, target: 'source', create: false });
    },
    onSuccess: setSession,
    onError: (error: Error) => toast.error(error.message),
  });
  const rows = [...(accounts ?? [])].sort((a, b) => Number(b.state === 'flagged') - Number(a.state === 'flagged'));
  return (
    <section className="panel">
      {session && credentialId ? (
        <GatewayConsole
          credentialId={credentialId}
          session={session}
          onClose={() => setSession(null)}
          onFinished={() => {
            setSession(null);
            toast.success('Browser closed. If the clip rendered, clear the flag.');
            onChanged();
          }}
        />
      ) : null}
      <header className="flex items-center justify-between border-b border-line-bright/30 px-4 py-2">
        <h2 className="font-display text-[15px] font-semibold text-text">Flow accounts</h2>
        <span className="text-[11px] text-text-faint">
          {rows.filter((a) => a.state === 'flagged').length} flagged · {rows.filter((a) => a.usable && a.state !== 'flagged').length} healthy · {rows.length} total
        </span>
      </header>
      {loading ? <p className="px-4 py-3 text-xs text-text-faint">Reading the gateway…</p> : null}
      {!loading && rows.length === 0 ? <p className="px-4 py-3 text-xs text-text-faint">No Flow accounts, or the gateway did not answer.</p> : null}
      <ul className="divide-y divide-line-bright/25">
        {rows.map((a) => (
          <li key={a.account} className="flex items-center gap-3 px-4 py-2">
            {a.state === 'flagged' ? <Flag className="size-3.5 shrink-0 text-state-failed" /> : <ShieldCheck className={clsx('size-3.5 shrink-0', a.usable ? 'text-state-completed' : 'text-text-faint')} />}
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs text-text">{a.email ?? a.account}</div>
              <div className="truncate text-[11px] text-text-dim">
                {a.state === 'flagged'
                  ? `Flagged until ${a.flagged_until ? new Date(a.flagged_until).toLocaleString() : '?'} — “${a.flag_reason ?? 'unusual activity'}”`
                  : !a.usable
                    ? 'Not usable (signed out, cooling or out of credits)'
                    : a.state === 'busy'
                      ? 'Rendering a clip'
                      : 'Ready'}
                {typeof a.credits === 'number' ? ` · ${a.credits} credits` : ''}
              </div>
            </div>
            {a.state === 'flagged' ? (
              <Button
                size="sm"
                variant="ghost"
                icon={<ExternalLink className="size-3" />}
                disabled={openFlow.isPending || Boolean(session)}
                onClick={() => openFlow.mutate(a.account)}
                title="Open flow.google.com in this account's browser on the gateway — make one clip by hand, then Finish"
              >
                Open Flow
              </Button>
            ) : null}
            {a.state === 'flagged' ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={unflag.isPending}
                onClick={async () => {
                  const ok = await confirm({
                    title: `Clear the flag on ${a.email ?? a.account}?`,
                    body: 'Only if it works again — sign it in and try one video by hand on flow.google.com first. Sending work to a still-flagged account deepens the flag.',
                    confirmLabel: 'Clear the flag',
                  });
                  if (ok) unflag.mutate(a.account);
                }}
              >
                Unflag
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
