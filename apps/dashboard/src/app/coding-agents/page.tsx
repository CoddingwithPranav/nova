'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Clock, ExternalLink, Eye, EyeOff, Loader2, Trash2 } from 'lucide-react';
import type { CredentialDto } from '@homelab/shared';
import { api, type SandboxRow } from '@/lib/api';
import { PageHeader } from '@/components/page-header';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { formatRelativeTime } from '@/lib/format';

/**
 * Coding agents (docs/coding-agents.md): the Claude Code and Codex accounts
 * the two nodes run on, and the sandboxes their runs leave behind — each with
 * its preview, for as long as it is kept.
 */
export default function CodingAgentsPage() {
  const status = useQuery({ queryKey: ['coding-agents', 'status'], queryFn: api.codingAgents.status, refetchInterval: 30_000 });
  return (
    <div className="space-y-6">
      <PageHeader eyebrow="Build" title="Coding agents" />
      <p className="max-w-3xl text-xs text-text-dim">
        The Claude Code and Codex nodes run the official CLIs on your own subscriptions, each in a sandbox of its own: no access to this
        server, its database or your network — only the internet, through a proxy. What a run builds comes back as files, and anything
        viewable gets a preview link here.
      </p>
      {status.data && !status.data.ok ? (
        <div className="rounded-2xl border border-state-failed/40 bg-state-failed/5 px-4 py-3 text-xs text-state-failed">
          {status.data.configured
            ? `The sandboxer is not answering: ${status.data.message ?? 'unknown error'}.`
            : 'This lab has no sandboxer yet. On a laptop run `pnpm sandbox:up` and set SANDBOXER_URL; a deployment starts it with the rest.'}
        </div>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <ClaudeAccounts />
        <CodexAccounts />
      </div>
      <Sandboxes max={status.data?.max ?? null} />
    </div>
  );
}

function Panel({ title, children, aside }: { title: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-line-bright/50 bg-panel">
      <header className="flex items-center justify-between border-b border-line px-4 py-2.5">
        <h2 className="font-display text-sm text-text">{title}</h2>
        {aside}
      </header>
      <div className="space-y-3 px-4 py-3">{children}</div>
    </section>
  );
}

function AccountList({ rows }: { rows: CredentialDto[] | undefined }) {
  if (!rows) return <p className="text-xs text-text-faint">Loading…</p>;
  if (rows.length === 0) return <p className="text-xs text-text-faint">No account connected yet.</p>;
  return (
    <ul className="space-y-1">
      {rows.map((row) => (
        <li key={row.id} className="flex items-center justify-between rounded-2xl border border-line-bright/50 px-2.5 py-1.5 text-xs">
          <span className="text-text">{row.name}</span>
          <span className="text-text-faint">added {formatRelativeTime(row.createdAt)}</span>
        </li>
      ))}
    </ul>
  );
}

function ClaudeAccounts() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const accounts = useQuery({ queryKey: ['credentials', 'claude-code'], queryFn: () => api.credentials.list('claude-code') });
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const add = useMutation({
    mutationFn: () => api.credentials.create({ type: 'claude-code', name: name.trim() || 'Claude account', values: { token: token.trim() } }),
    onSuccess: () => {
      setToken('');
      setName('');
      toast.success('Claude account connected');
      void queryClient.invalidateQueries({ queryKey: ['credentials', 'claude-code'] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  return (
    <Panel title="Claude Code">
      <AccountList rows={accounts.data} />
      <ol className="list-decimal space-y-0.5 pl-4 text-[11px] text-text-dim">
        <li>
          On any computer with Claude Code, run <code className="text-text">claude setup-token</code> and sign in with the account whose
          Pro or Max plan the lab should use.
        </li>
        <li>Paste the token it prints (it starts <code className="text-text">sk-ant-oat</code>). It is shown once and lasts a year.</li>
      </ol>
      <div className="flex flex-wrap gap-2">
        <input value={name} onChange={(event) => setName(event.target.value)} placeholder="Name (e.g. your email)" className="min-w-40 flex-1 rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-xs text-text" />
        <input value={token} onChange={(event) => setToken(event.target.value)} type="password" placeholder="sk-ant-oat01-…" className="min-w-56 flex-[2] rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-xs text-text" />
        <Button variant="primary" size="sm" disabled={!/^sk-ant-/.test(token.trim()) || add.isPending} onClick={() => add.mutate()}>
          {add.isPending ? 'Saving…' : 'Connect'}
        </Button>
      </div>
    </Panel>
  );
}

function CodexAccounts() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const accounts = useQuery({ queryKey: ['credentials', 'codex'], queryFn: () => api.credentials.list('codex') });
  const [login, setLogin] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  const [authJson, setAuthJson] = useState('');
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['credentials', 'codex'] });

  const start = useMutation({ mutationFn: api.codingAgents.startCodexLogin, onSuccess: (body) => setLogin(body.id), onError: (error: Error) => toast.error(error.message) });
  const progress = useQuery({
    queryKey: ['coding-agents', 'codex-login', login],
    queryFn: () => api.codingAgents.codexLogin(login!),
    enabled: Boolean(login),
    refetchInterval: 3000,
  });
  useEffect(() => {
    if (!progress.data) return;
    if (progress.data.done) {
      toast.success(`Codex connected${progress.data.account ? ` as ${progress.data.account}` : ''}`);
      setLogin(null);
      refresh();
    } else if (progress.data.failed) {
      toast.error('The sign-in was refused or expired. Start it again.');
      setLogin(null);
    }
  }, [progress.data?.done, progress.data?.failed]);

  const importAuth = useMutation({
    mutationFn: () => api.codingAgents.importCodex(authJson.trim()),
    onSuccess: (body) => {
      toast.success(`Codex connected${body.account ? ` as ${body.account}` : ''}`);
      setAuthJson('');
      setPasting(false);
      refresh();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <Panel
      title="Codex"
      aside={
        <button type="button" onClick={() => setPasting((value) => !value)} className="text-[11px] text-text-dim hover:text-signal">
          {pasting ? 'Sign in instead' : 'Paste auth.json instead'}
        </button>
      }
    >
      <AccountList rows={accounts.data} />
      {pasting ? (
        <div className="space-y-2">
          <p className="text-[11px] text-text-dim">
            The contents of <code className="text-text">~/.codex/auth.json</code> from a computer where <code className="text-text">codex login</code>{' '}
            signed in with ChatGPT. Do not keep using it there afterwards: Codex rotates its tokens, and two copies sign each other out.
          </p>
          <textarea value={authJson} onChange={(event) => setAuthJson(event.target.value)} rows={4} className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 font-code text-[11px] text-text" />
          <Button variant="primary" size="sm" disabled={authJson.trim().length < 20 || importAuth.isPending} onClick={() => importAuth.mutate()}>
            Save
          </Button>
        </div>
      ) : login ? (
        <div className="space-y-2 rounded-2xl border border-signal/40 bg-signal/5 px-3 py-2.5">
          {progress.data?.url && progress.data.code ? (
            <>
              <p className="text-xs text-text">
                Open{' '}
                <a href={progress.data.url} target="_blank" rel="noreferrer" className="text-signal underline">
                  {progress.data.url}
                </a>
                , sign in with ChatGPT and enter this code:
              </p>
              <p className="text-2xl tracking-widest text-signal">{progress.data.code}</p>
              <p className="flex items-center gap-1.5 text-[11px] text-text-faint">
                <Loader2 className="size-3 animate-spin" /> Waiting for you to approve it — the code lasts 15 minutes.
              </p>
            </>
          ) : (
            <p className="flex items-center gap-1.5 text-xs text-text-dim">
              <Loader2 className="size-3 animate-spin" /> Asking OpenAI for a sign-in code…
            </p>
          )}
          <Button size="sm" variant="ghost" onClick={() => { void api.codingAgents.endCodexLogin(login); setLogin(null); }}>
            Cancel
          </Button>
        </div>
      ) : (
        <>
          <p className="text-[11px] text-text-dim">
            Needs a ChatGPT Plus or Pro plan, and device sign-in allowed in ChatGPT → Settings → Security.
          </p>
          <Button variant="primary" size="sm" disabled={start.isPending} onClick={() => start.mutate()}>
            Sign in with ChatGPT
          </Button>
        </>
      )}
    </Panel>
  );
}

function Sandboxes({ max }: { max: number | null }) {
  const sandboxes = useQuery({ queryKey: ['coding-agents', 'sandboxes'], queryFn: api.codingAgents.sandboxes, refetchInterval: 15_000, retry: false });
  const rows = sandboxes.data ?? [];
  return (
    <Panel title={`Sandboxes${max ? ` · ${rows.length} of ${max}` : ''}`}>
      {sandboxes.isError ? <p className="text-xs text-text-faint">The sandboxer is not reachable.</p> : null}
      {!sandboxes.isError && rows.length === 0 ? (
        <p className="text-xs text-text-faint">None yet. A Claude Code or Codex run makes one, and keeps it for the hours its node says.</p>
      ) : null}
      <ul className="space-y-2">
        {rows.map((row) => (
          <SandboxItem key={row.id} row={row} />
        ))}
      </ul>
    </Panel>
  );
}

function SandboxItem({ row }: { row: SandboxRow }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [showing, setShowing] = useState(false);
  const [files, setFiles] = useState(false);
  const tree = useQuery({ queryKey: ['coding-agents', 'files', row.id], queryFn: () => api.codingAgents.files(row.id), enabled: files });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['coding-agents', 'sandboxes'] });
  const extend = useMutation({ mutationFn: () => api.codingAgents.touch(row.id, 8), onSuccess: refresh, onError: (error: Error) => toast.error(error.message) });
  const remove = useMutation({ mutationFn: () => api.codingAgents.remove(row.id), onSuccess: refresh, onError: (error: Error) => toast.error(error.message) });
  const preview = row.previewPort && row.previewPath ? api.codingAgents.previewUrl(row.previewPath) : null;

  return (
    <li className="rounded-2xl border border-line-bright/50">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <span className={clsx('size-2 rounded-full', row.running ? 'bg-state-running' : 'bg-text-faint')} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs text-text">{row.label ?? row.id}</p>
          <p className="text-[11px] text-text-faint">
            {row.id} · {row.running ? 'running' : 'stopped (starts again on use)'}
            {row.expiresAt ? ` · removed ${formatRelativeTime(row.expiresAt)}` : ''}
          </p>
        </div>
        {preview ? (
          <>
            <Button size="sm" onClick={() => setShowing((value) => !value)}>
              {showing ? <EyeOff className="size-3" /> : <Eye className="size-3" />} Preview
            </Button>
            <a href={preview} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[11px] text-signal hover:underline">
              <ExternalLink className="size-3" /> Open
            </a>
          </>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => setFiles((value) => !value)}>
          Files
        </Button>
        <Button size="sm" variant="ghost" disabled={extend.isPending} onClick={() => extend.mutate()}>
          <Clock className="size-3" /> +8 h
        </Button>
        <Button size="sm" variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
          <Trash2 className="size-3" />
        </Button>
      </div>
      {showing && preview ? (
        <div className="border-t border-line">
          {/* The page is untrusted: it is served with CSP sandbox from its own
              capability path, and framed here with no same-origin either. */}
          <iframe src={preview} title={`Preview of ${row.id}`} sandbox="allow-scripts allow-forms allow-popups allow-modals" className="h-[70vh] w-full bg-white" />
          <p className="px-3 py-1.5 text-[11px] text-text-faint">
            Anyone with the Open link can see this preview until the sandbox is removed — share it, or don&apos;t.
          </p>
        </div>
      ) : null}
      {files ? (
        <div className="max-h-64 overflow-auto border-t border-line px-3 py-2 text-[11px] text-text-dim">
          {tree.isLoading ? 'Reading…' : (tree.data ?? []).map((file) => <div key={file.path}>{file.path}</div>)}
        </div>
      ) : null}
    </li>
  );
}
