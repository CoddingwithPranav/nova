'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Check, Copy, Loader2, RefreshCw, Trash2, UserPlus } from 'lucide-react';
import type { AntigravityAccountDto, AntigravityToolCall } from '@homelab/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm';
import { ConnectPanel } from '@/components/antigravity/connect-panel';

// ─── Readiness / quota ───────────────────────────────────────────────────────

/**
 * Per-account readiness, cooldown, and the tightest quota bucket.
 *
 * It recommends an account only for a *new* chat and never moves an existing
 * conversation — the rule the whole integration keeps.
 */
/**
 * Connecting another Google account, from anywhere in the page.
 *
 * The flow itself is `ConnectPanel`, which the empty state has always used —
 * this only gives it a door when accounts already exist. Every account the
 * lab holds serves the whole system: a connected one is a pooled credential,
 * so the scheduler hands node work to it like any other (ADR 0032).
 */
export function ConnectAccountPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="Add a Google account" subtitle="It joins the pool: every node that asks Antigravity can use it, and work moves to it when another account is rate-limited." size="md">
      {/* `compact` drops the panel's own chrome, which the modal already
          provides — but the caveat goes with it, and that one is worth
          keeping in front of someone about to sign a second account in. */}
      <p className="mb-3 text-xs text-text-dim">
        An unofficial client for a private Google API. Google may change it, block it, or restrict the account.
      </p>
      <ConnectPanel compact onConnected={onClose} />
    </Modal>
  );
}

export function QuotaPanel({ open, onClose, accounts, onAdd }: { open: boolean; onClose: () => void; accounts: AntigravityAccountDto[]; onAdd?: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const readiness = useQuery({
    queryKey: ['antigravity', 'readiness'],
    queryFn: api.antigravity.readiness,
    enabled: open,
    staleTime: 60_000,
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.antigravity.removeAccount(id),
    onSuccess: (result) => {
      const said = result.conversations ?? 0;
      toast.success(`Account removed${said > 0 ? `, with ${said} conversation${said === 1 ? '' : 's'}` : ''}.`);
      void queryClient.invalidateQueries({ queryKey: ['antigravity'] });
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const removeAccount = async (account: AntigravityAccountDto) => {
    const name = account.email ?? account.id;
    const ok = await confirm({
      title: `Disconnect ${name}?`,
      danger: true,
      confirmLabel: 'Disconnect',
      body: (
        <>
          <span className="block">
            The account is its sealed refresh token, so removing it is the sign-out — and
            everything said on it is deleted with it, because a transcript pinned to an account
            that is gone cannot be continued.
          </span>
          <span className="mt-2 block">
            Sign in again from Add account whenever you like; Google is not told anything by this.
          </span>
        </>
      ),
    });
    if (ok) remove.mutate(account.id);
  };

  return (
    <Modal open={open} onClose={onClose} title="Accounts" subtitle="Readiness and quota. A quota read is the only check that proves an account can generate." size="md"
      footer={
        <span className="flex items-center gap-1">
          {onAdd && <Button size="sm" icon={<UserPlus className="size-3" />} onClick={onAdd}>Add account</Button>}
          <Button variant="ghost" size="sm" icon={readiness.isFetching ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />} onClick={() => readiness.refetch()}>Refresh</Button>
        </span>
      }>
      <ul className="divide-y divide-line">
        {/* Every account, including the ones that cannot generate: an account
            Google has refused is exactly the one an operator came here to
            remove, and filtering it out left no way to reach it. */}
        {accounts.map((account) => {
          const blocked = account.accountIneligible
            ? 'Google says this account is not entitled to Antigravity'
            : account.verificationRequired
              ? 'Google wants this account verified'
              : !account.enabled
                ? 'Switched off'
                : null;
          const status = readiness.data?.data.find((s) => s.id === account.id);
          const lowest = status?.buckets.reduce<{ group: string; pct: number; resets: string | null } | null>((low, b) => {
            if (b.remainingPercent === null) return low;
            return !low || b.remainingPercent < low.pct ? { group: b.group, pct: b.remainingPercent, resets: b.resetsAt } : low;
          }, null);
          const recommended = readiness.data?.recommendedAccountId === account.id;
          return (
            <li key={account.id} className="grid grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-3 py-2.5">
              <span className="grid size-9 place-items-center bg-signal font-display font-bold text-ink">{(account.email ?? '?')[0]?.toUpperCase()}</span>
              <span className="min-w-0">
                <span className="block truncate text-xs text-text">{account.email ?? account.id}{recommended && <span className="ml-1.5 border border-signal/40 px-1 text-[9px] uppercase text-signal">new chats</span>}</span>
                <span className="block text-[10px] leading-snug text-text-dim">
                  {blocked ? blocked
                    : readiness.isPending ? 'Checking quota…'
                    : status?.cooldownUntil ? `Cooling down until ${new Date(status.cooldownUntil).toLocaleTimeString()}`
                    : status?.error ? status.error
                    : lowest ? `${lowest.group} ${lowest.pct}%${lowest.resets ? ` · resets ${new Date(lowest.resets).toLocaleDateString()}` : ''}`
                    : status?.ready ? 'Ready' : 'Unavailable'}
                  {account.poolSlots === 0 && ' · not used by nodes'}
                </span>
              </span>
              <span className="flex items-center gap-1">
                <i className={clsx('size-2 rounded-full', !blocked && status?.ready ? 'bg-state-completed' : 'bg-state-failed')} aria-label={status?.ready ? 'Ready' : 'Not ready'} />
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Disconnect ${account.email ?? account.id}`}
                  title="Disconnect this account and delete its chats"
                  disabled={remove.isPending}
                  onClick={() => void removeAccount(account)}
                  icon={remove.isPending && remove.variables === account.id ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                />
              </span>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}

// ─── Function declarations ───────────────────────────────────────────────────

/**
 * OpenAI-style function declarations, held in this browser.
 *
 * The lab stores none and executes none: if the model asks for one, the chat
 * pauses and a person pastes the result. That is the whole point of the
 * feature — no evaluator, no shell — and why they live in localStorage rather
 * than a table.
 */
export function ToolsPanel({ open, onClose, tools, onSave }: { open: boolean; onClose: () => void; tools: Record<string, unknown>[]; onSave: (tools: Record<string, unknown>[]) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) { setText(tools.length ? JSON.stringify(tools, null, 2) : ''); setError(null); }
  }, [open, tools]);

  const save = () => {
    if (!text.trim()) { onSave([]); onClose(); return; }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!Array.isArray(parsed)) throw new Error('Expected a JSON array of tool declarations');
      onSave(parsed as Record<string, unknown>[]);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Invalid JSON');
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Function declarations" subtitle="Sent with every turn. If the model calls one, the chat pauses until you paste the result — nothing runs it for you." size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" onClick={save}>Save</Button></>}>
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={14} spellCheck={false} placeholder={'[\n  { "type": "function", "function": { "name": "lookup", "description": "…", "parameters": { "type": "object", "properties": {} } } }\n]'} className="w-full resize-y rounded-xl border border-line-bright/50 bg-ink p-2.5 font-code text-[11px] leading-relaxed text-text focus:border-signal focus:outline-none" />
      {error && <p className="mt-2 text-xs text-state-failed">{error}</p>}
      <p className="mt-2 text-[11px] text-text-faint">Cannot be combined with web search on the same turn — Google runs one or the other, and the lab refuses the mix rather than silently dropping one.</p>
    </Modal>
  );
}

// ─── Pending call ────────────────────────────────────────────────────────────

export function ToolCallPanel({ call, busy, onSubmit }: { call: AntigravityToolCall; busy: boolean; onSubmit: (result: string) => void }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState('');

  return (
    <>
      <div className="mx-auto mb-2 flex w-full max-w-3xl items-center gap-3 rounded-panel border border-signal/40 bg-signal/5 px-3 py-2">
        <span className="min-w-0 flex-1">
          <strong className="block text-xs text-text">The model called <code className="font-code text-signal">{call.function.name}</code> and is waiting.</strong>
          <small className="block truncate text-[10px] text-text-dim">{call.function.arguments}</small>
        </span>
        <Button variant="primary" size="sm" disabled={busy} onClick={() => setOpen(true)}>Submit result</Button>
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title={`Result for ${call.function.name}`} subtitle="Paste what the function returned. JSON or plain text — it is sent back as-is." size="md"
        footer={<><Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button><Button variant="primary" disabled={!result.trim()} onClick={() => { onSubmit(result.trim()); setOpen(false); setResult(''); }}>Send to model</Button></>}>
        <pre className="mb-2 max-h-32 overflow-auto rounded-2xl border border-line-bright/50 bg-ink p-2 font-code text-[11px] text-text-dim">{call.function.arguments}</pre>
        <textarea autoFocus value={result} onChange={(e) => setResult(e.target.value)} rows={8} className="w-full resize-y rounded-xl border border-line-bright/50 bg-ink p-2.5 font-code text-[11px] text-text focus:border-signal focus:outline-none" />
      </Modal>
    </>
  );
}

// ─── API access ──────────────────────────────────────────────────────────────

/**
 * What another tool needs to point an OpenAI SDK at this lab.
 *
 * No key is minted or revealed here. The lab's own API keys — Settings → API
 * keys — are what the bearer guard accepts, so that is where a key comes
 * from. The standalone server had to reveal its own generated key because it
 * had no other notion of a caller; this lab does.
 */
export function AccessPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const access = useQuery({ queryKey: ['antigravity', 'access'], queryFn: api.antigravity.access, enabled: open });
  const base = typeof window === 'undefined' ? '' : `${window.location.origin}${process.env.NEXT_PUBLIC_API_URL?.startsWith('/') ? process.env.NEXT_PUBLIC_API_URL : ''}/v1`;
  const snippet = `curl -sS ${base}/chat/completions \\
  -H "Authorization: Bearer YOUR_LAB_API_KEY" \\
  -H "x-antigravity-account-id: ACCOUNT_ID" \\
  -H 'Content-Type: application/json' \\
  -d '{"model":"antigravity-gemini-3.8-flash","messages":[{"role":"user","content":"Say hello in five words."}]}'`;

  return (
    <Modal open={open} onClose={onClose} title="API access" subtitle="An OpenAI-compatible endpoint any SDK can use. Keys come from Settings → API keys." size="lg">
      <Section title="Base URL" hint="Set this as the OpenAI SDK base URL."><Code text={base} /></Section>
      <Section title="Accounts" hint="Pick one with x-antigravity-account-id. The first listed is the default.">
        {access.data?.accounts.length ? (
          <ul className="divide-y divide-line">{access.data.accounts.map((a) => (
            <li key={a.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-2"><span className="truncate text-xs text-text">{a.email ?? '—'}</span><code className="font-code text-[11px] text-signal">{a.id}</code></li>
          ))}</ul>
        ) : <p className="text-xs text-text-faint">No accounts connected.</p>}
      </Section>
      <Section title="Chat completion"><Code text={snippet} /></Section>
      <p className="text-[11px] text-text-faint">Streaming uses the same route with <code className="font-code">&quot;stream&quot;: true</code>. <code className="font-code">reasoning_effort</code> and <code className="font-code">web_search</code> are accepted; <code className="font-code">GET /v1/models</code> lists what each model supports.</p>
    </Modal>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return <section className="border-b border-line py-3 last:border-0"><h3 className="font-display text-sm text-text">{title}</h3>{hint && <p className="mb-2 text-[11px] text-text-dim">{hint}</p>}{children}</section>;
}

function Code({ text }: { text: string }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-1">
      <pre className="overflow-auto whitespace-pre-wrap break-all rounded-2xl border border-line-bright/50 bg-ink p-2.5 font-code text-[11px] leading-relaxed text-signal">{text}</pre>
      <button type="button" aria-label="Copy" className="grid w-9 place-items-center rounded-full border border-line-bright/50 text-text-dim hover:text-signal" onClick={async () => { try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1400); } catch { toast.error('Clipboard blocked'); } }}>
        {copied ? <Check className="size-3.5 text-state-completed" /> : <Copy className="size-3.5" />}
      </button>
    </div>
  );
}
