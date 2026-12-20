'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ChevronRight, KeyRound, Plug, Plus, RefreshCw, ShieldAlert, Trash2, X } from 'lucide-react';
import {
  MCP_MAX_TOOLS_PER_TURN,
  type McpAuthMode,
  type McpConnectOutcome,
  type McpServerDto,
  type McpToolPolicy,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm';

const FIELD =
  'w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text placeholder:text-text-faint focus:border-signal focus:outline-none';

export const MCP_QUERY = ['mcp', 'servers'] as const;

/**
 * Connect MCP servers for Nova (docs/adr/0039).
 *
 * One component, mounted in Nova's header and as Settings → MCP, so there is
 * one place a server is described. Each tool is Off, Ask or Auto: Ask puts the
 * call behind Nova's confirm card, Auto runs it. The default comes from the
 * server's own annotations, which are hints — a read-only tool starts on
 * Auto, everything else on Ask.
 */
export function McpPanel() {
  const queryClient = useQueryClient();
  const servers = useQuery({ queryKey: MCP_QUERY, queryFn: () => api.mcp.servers() });
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  // The OAuth popup reports back through the callback page.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; status?: string; message?: string } | null;
      if (data?.type !== 'mcp-auth') return;
      void queryClient.invalidateQueries({ queryKey: MCP_QUERY });
      setNotice(
        data.status === 'ready'
          ? { tone: 'ok', text: 'Signed in. Its tools are listed below.' }
          : { tone: 'error', text: data.message ?? 'The sign-in did not complete.' },
      );
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [queryClient]);

  const outcome = (result: McpConnectOutcome) => {
    void queryClient.invalidateQueries({ queryKey: MCP_QUERY });
    if (result.kind === 'ready') {
      setNotice({ tone: 'ok', text: `${result.server.name}: ${result.server.tools.length} tools, ${result.latencyMs} ms.` });
    } else if (result.kind === 'needs_auth') {
      setNotice({ tone: 'ok', text: `${result.server.name} wants a sign-in — finish it in the window that opened.` });
      openAuthorization(result.authorizeUrl);
    } else {
      setNotice({ tone: 'error', text: `${result.server.name}: ${result.message}` });
    }
  };

  const list = servers.data?.data ?? [];
  const exposed = list
    .filter((server) => server.enabled)
    .reduce((sum, server) => sum + server.tools.filter((tool) => tool.policy !== 'off').length, 0);

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-[15px] font-semibold text-text">MCP servers</h2>
          <p className="mt-1 text-xs text-text-dim">
            Outside tools Nova can call, over HTTP. Ask puts a call behind the confirm card; Auto runs it.
          </p>
        </div>
        <Button variant="primary" size="sm" icon={<Plus size={12} aria-hidden />} onClick={() => setAdding(true)}>
          Add server
        </Button>
      </div>

      {exposed > MCP_MAX_TOOLS_PER_TURN ? (
        <p className="rounded-lg border border-state-waiting/40 px-3 py-2 text-xs text-state-waiting">
          {exposed} tools are switched on; Nova sees the first {MCP_MAX_TOOLS_PER_TURN}. Switch off the ones you do not
          use.
        </p>
      ) : null}

      {notice ? (
        <p
          className={clsx(
            'flex items-start gap-2 rounded-lg border px-3 py-2 text-xs',
            notice.tone === 'ok' ? 'border-line text-text-dim' : 'border-state-failed/40 text-state-failed',
          )}
        >
          <span className="flex-1">{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-text-faint hover:text-text">
            <X size={12} aria-hidden />
            <span className="sr-only">Dismiss</span>
          </button>
        </p>
      ) : null}

      {adding ? <AddServer onDone={(result) => { setAdding(false); if (result) outcome(result); }} /> : null}

      {servers.isLoading ? <p className="text-xs text-text-faint">Loading…</p> : null}
      {servers.isError ? <p className="text-xs text-state-failed">Could not load the MCP servers.</p> : null}
      {!servers.isLoading && list.length === 0 && !adding ? (
        <p className="rounded-lg border border-dashed border-line px-3 py-6 text-center text-xs text-text-faint">
          No servers yet. Try DeepWiki — https://mcp.deepwiki.com/mcp — which needs no sign-in.
        </p>
      ) : null}

      {list.map((server) => (
        <ServerCard key={server.id} server={server} onOutcome={outcome} onError={(text) => setNotice({ tone: 'error', text })} />
      ))}
    </div>
  );
}

/** A popup when the browser allows one; the whole tab when it does not (phones). */
function openAuthorization(url: string) {
  const popup = window.open(url, 'mcp-auth', 'width=560,height=720');
  if (!popup) window.location.href = url;
}

function AddServer({ onDone }: { onDone: (result: McpConnectOutcome | null) => void }) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [mode, setMode] = useState<'detect' | McpAuthMode>('detect');
  const [headers, setHeaders] = useState<{ key: string; value: string }[]>([{ key: 'Authorization', value: '' }]);
  const [error, setError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: () =>
      api.mcp.create({
        name: name.trim(),
        url: url.trim(),
        ...(mode === 'detect' ? {} : { auth: mode }),
        ...(mode === 'headers'
          ? { headers: Object.fromEntries(headers.filter((h) => h.key.trim() && h.value).map((h) => [h.key.trim(), h.value])) }
          : {}),
      }),
    onSuccess: (result) => onDone(result),
    onError: (cause) => setError(cause instanceof Error ? cause.message : 'Could not add the server.'),
  });

  // A name from the host, so pasting a URL is most of the form.
  const suggest = (value: string) => {
    setUrl(value);
    if (name) return;
    try {
      const host = new URL(value).hostname.replace(/^(www|mcp|api)\./, '').split('.')[0];
      if (host) setName(host.charAt(0).toUpperCase() + host.slice(1));
    } catch {
      // Not a URL yet.
    }
  };

  return (
    <form
      className="panel space-y-3 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        create.mutate();
      }}
    >
      <label className="block">
        <span className="text-xs text-text-dim">Server URL</span>
        <input
          autoFocus
          value={url}
          onChange={(event) => suggest(event.target.value)}
          placeholder="https://mcp.example.com/mcp"
          className={clsx(FIELD, 'mt-1 ')}
          inputMode="url"
        />
      </label>
      <label className="block">
        <span className="text-xs text-text-dim">Name</span>
        <input value={name} onChange={(event) => setName(event.target.value)} placeholder="GitHub" className={clsx(FIELD, 'mt-1')} />
      </label>

      <fieldset>
        <legend className="text-xs text-text-dim">Sign-in</legend>
        <div className="mt-1 flex flex-wrap gap-1">
          {(
            [
              ['detect', 'Detect'],
              ['none', 'None'],
              ['headers', 'API key / headers'],
              ['oauth', 'OAuth'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setMode(value)}
              className={clsx(
                'rounded-full border px-2.5 py-1 text-xs',
                mode === value ? 'border-signal bg-signal/10 text-text' : 'border-line text-text-dim hover:text-text',
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <p className="mt-1 text-[11px] text-text-faint">
          {mode === 'detect'
            ? 'Connects without credentials, and starts an OAuth sign-in if the server asks for one.'
            : mode === 'oauth'
              ? 'Registers the lab with the server’s authorization server and opens its sign-in page.'
              : mode === 'headers'
                ? 'Sent on every request. Stored sealed in the vault and never shown again.'
                : 'For a public server.'}
        </p>
      </fieldset>

      {mode === 'headers' ? (
        <HeaderRows rows={headers} onChange={setHeaders} placeholder="Bearer …" />
      ) : null}

      {error ? <p className="text-xs text-state-failed">{error}</p> : null}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={() => onDone(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={!url.trim() || !name.trim() || create.isPending}>
          {create.isPending ? 'Connecting…' : 'Connect'}
        </Button>
      </div>
    </form>
  );
}

function HeaderRows({
  rows,
  onChange,
  placeholder,
}: {
  rows: { key: string; value: string }[];
  onChange: (rows: { key: string; value: string }[]) => void;
  placeholder: string;
}) {
  const set = (index: number, patch: Partial<{ key: string; value: string }>) =>
    onChange(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)));
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <div key={index} className="flex gap-2">
          <input
            value={row.key}
            onChange={(event) => set(index, { key: event.target.value })}
            placeholder="Header"
            className={clsx(FIELD, 'w-40 text-xs')}
          />
          <input
            type="password"
            autoComplete="off"
            value={row.value}
            onChange={(event) => set(index, { value: event.target.value })}
            placeholder={placeholder}
            className={clsx(FIELD, 'text-xs')}
          />
          <button
            type="button"
            onClick={() => onChange(rows.filter((_, at) => at !== index))}
            className="px-1 text-text-faint hover:text-state-failed"
          >
            <X size={13} aria-hidden />
            <span className="sr-only">Remove header</span>
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => onChange([...rows, { key: '', value: '' }])}
        className="text-xs text-signal hover:underline"
      >
        Add a header
      </button>
    </div>
  );
}

const STATUS: Record<McpServerDto['status'], { label: string; tone: string }> = {
  ready: { label: 'Connected', tone: 'bg-state-completed' },
  needs_auth: { label: 'Needs sign-in', tone: 'bg-state-waiting' },
  error: { label: 'Failing', tone: 'bg-state-failed' },
  disabled: { label: 'Off', tone: 'bg-text-faint' },
  unknown: { label: 'Not checked', tone: 'bg-text-faint' },
};

function ServerCard({
  server,
  onOutcome,
  onError,
}: {
  server: McpServerDto;
  onOutcome: (result: McpConnectOutcome) => void;
  onError: (text: string) => void;
}) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [editingHeaders, setEditingHeaders] = useState(false);
  const [headers, setHeaders] = useState<{ key: string; value: string }[]>([]);

  const fail = (cause: unknown) => onError(cause instanceof Error ? cause.message : 'That did not work.');
  const saved = (next: McpServerDto) =>
    queryClient.setQueryData<{ data: McpServerDto[] }>(MCP_QUERY, (current) =>
      current ? { data: current.data.map((entry) => (entry.id === next.id ? next : entry)) } : current,
    );

  const update = useMutation({
    mutationFn: (changes: Parameters<typeof api.mcp.update>[1]) => api.mcp.update(server.id, changes),
    onSuccess: saved,
    onError: fail,
  });
  const refresh = useMutation({ mutationFn: () => api.mcp.refresh(server.id), onSuccess: onOutcome, onError: fail });
  const authorize = useMutation({
    mutationFn: () => api.mcp.authorize(server.id),
    onSuccess: ({ authorizeUrl }) => openAuthorization(authorizeUrl),
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: () => api.mcp.remove(server.id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: MCP_QUERY }),
    onError: fail,
  });

  const status = STATUS[server.status];
  const on = server.tools.filter((tool) => tool.policy !== 'off').length;

  return (
    <section className="panel">
      <div className="flex items-center gap-3 p-3">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronRight size={14} aria-hidden className={clsx('shrink-0 text-text-faint transition-transform', open && 'rotate-90')} />
          <span className={clsx('size-2 shrink-0 rounded-full', status.tone)} title={status.label} aria-hidden />
          <span className="min-w-0">
            <span className="block truncate text-sm text-text">{server.name}</span>
            <span className="block truncate text-[11px] text-text-faint">
              {server.url} · {status.label}
              {server.tools.length > 0 ? ` · ${on}/${server.tools.length} tools on` : ''}
              {server.transport === 'sse' ? ' · legacy SSE' : ''}
            </span>
          </span>
        </button>

        <label className="flex items-center gap-1.5 text-xs text-text-dim" title="Offer this server's tools to Nova">
          <input
            type="checkbox"
            checked={server.enabled}
            onChange={(event) => update.mutate({ enabled: event.target.checked })}
            className="accent-signal"
          />
          On
        </label>
        {server.auth === 'oauth' ? (
          <Button size="sm" icon={<KeyRound size={12} aria-hidden />} onClick={() => authorize.mutate()} disabled={authorize.isPending}>
            {server.status === 'needs_auth' ? 'Sign in' : 'Re-authorize'}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          icon={<RefreshCw size={12} aria-hidden className={clsx(refresh.isPending && 'animate-spin')} />}
          onClick={() => refresh.mutate()}
          disabled={refresh.isPending}
        >
          Test
        </Button>
        <button
          type="button"
          onClick={async () => {
            const yes = await confirm({
              title: `Remove ${server.name}?`,
              body: 'Nova loses its tools, and the stored credentials are deleted.',
              confirmLabel: 'Remove',
              danger: true,
            });
            if (yes) remove.mutate();
          }}
          className="p-1 text-text-faint hover:text-state-failed"
          title="Remove"
        >
          <Trash2 size={13} aria-hidden />
          <span className="sr-only">Remove {server.name}</span>
        </button>
      </div>

      {server.lastError ? (
        <p className="flex items-start gap-2 border-t border-line-bright/30 px-3 py-2 text-xs text-state-failed">
          <ShieldAlert size={13} aria-hidden className="mt-0.5 shrink-0" />
          {server.lastError}
        </p>
      ) : null}

      {open ? (
        <div className="border-t border-line-bright/30">
          {server.auth === 'headers' ? (
            <div className="border-b border-line-bright/30 px-3 py-2">
              {editingHeaders ? (
                <div className="space-y-2">
                  <HeaderRows rows={headers} onChange={setHeaders} placeholder="Leave empty to keep" />
                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setEditingHeaders(false)}>
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        update.mutate({
                          headers: Object.fromEntries(headers.filter((h) => h.key.trim()).map((h) => [h.key.trim(), h.value])),
                        });
                        setEditingHeaders(false);
                      }}
                    >
                      Save headers
                    </Button>
                  </div>
                </div>
              ) : (
                <p className="flex items-center justify-between gap-2 text-xs text-text-dim">
                  <span>
                    Sends {server.headerNames.length > 0 ? server.headerNames.join(', ') : 'no headers'} — values sealed.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setHeaders(server.headerNames.map((key) => ({ key, value: '' })));
                      setEditingHeaders(true);
                    }}
                    className="text-signal hover:underline"
                  >
                    Change
                  </button>
                </p>
              )}
            </div>
          ) : null}

          {server.tools.length === 0 ? (
            <p className="px-3 py-3 text-xs text-text-faint">
              {server.status === 'needs_auth' ? 'Sign in to list its tools.' : 'No tools listed yet — press Test.'}
            </p>
          ) : (
            <>
              <div className="flex items-center justify-between px-3 pt-2 pb-1">
                <span className="text-[9px] font-semibold uppercase tracking-wide text-text-faint">Tools</span>
                <span className="flex items-center gap-1 text-[11px] text-text-faint">
                  All:
                  {(['off', 'ask', 'auto'] as const).map((policy) => (
                    <button
                      key={policy}
                      type="button"
                      onClick={() => update.mutate({ toolPolicy: { '*': policy } })}
                      className="rounded-full px-1.5 py-0.5 capitalize hover:bg-panel-raised/70 hover:text-text"
                    >
                      {policy}
                    </button>
                  ))}
                </span>
              </div>
              <ul className="max-h-80 overflow-y-auto pb-1">
                {server.tools.map((tool) => (
                  <li key={tool.name} className="flex items-start gap-3 px-3 py-1.5 hover:bg-panel-raised/50">
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-sm text-text">
                        <span className="truncate">{tool.title ?? tool.annotations?.title ?? tool.name}</span>
                        {tool.annotations?.readOnlyHint ? <Badge>read-only</Badge> : null}
                        {tool.annotations?.destructiveHint ? <Badge warn>destructive</Badge> : null}
                      </p>
                      {tool.description ? (
                        <p className="line-clamp-2 text-xs text-text-faint">{tool.description}</p>
                      ) : null}
                    </div>
                    <PolicySwitch
                      value={tool.policy}
                      onChange={(policy) => update.mutate({ toolPolicy: { [tool.name]: policy } })}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

function Badge({ children, warn }: { children: string; warn?: boolean }) {
  return (
    <span
      className={clsx(
        'rounded-sm border px-1 text-[9px] uppercase',
        warn ? 'border-state-failed/40 text-state-failed' : 'border-line text-text-faint',
      )}
    >
      {children}
    </span>
  );
}

function PolicySwitch({ value, onChange }: { value: McpToolPolicy; onChange: (policy: McpToolPolicy) => void }) {
  return (
    <div role="radiogroup" className="flex shrink-0 overflow-hidden rounded-2xl border border-line-bright/50 text-[11px]">
      {(['off', 'ask', 'auto'] as const).map((policy) => (
        <button
          key={policy}
          type="button"
          role="radio"
          aria-checked={value === policy}
          onClick={() => onChange(policy)}
          className={clsx(
            'px-2 py-0.5 capitalize',
            value === policy
              ? policy === 'auto'
                ? 'bg-signal/15 text-signal'
                : policy === 'ask'
                  ? 'bg-panel-raised text-text'
                  : 'bg-panel-raised text-text-faint'
              : 'text-text-faint hover:text-text',
          )}
        >
          {policy}
        </button>
      ))}
    </div>
  );
}

/** The header chip: how many servers and tools, and a dot when one needs a person. */
export function McpButton({ onOpen, compact = false }: { onOpen: () => void; compact?: boolean }) {
  const servers = useQuery({ queryKey: MCP_QUERY, queryFn: () => api.mcp.servers() });
  const list = (servers.data?.data ?? []).filter((server) => server.enabled);
  const tools = list.reduce((sum, server) => sum + server.tools.filter((tool) => tool.policy !== 'off').length, 0);
  const attention = list.some((server) => server.status === 'needs_auth' || server.status === 'error');
  return (
    <button
      type="button"
      onClick={onOpen}
      className={
        compact
          ? 'relative grid size-8 shrink-0 place-items-center rounded-full transition-colors text-text-dim hover:bg-panel-raised/70 hover:text-text'
          : 'relative flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium whitespace-nowrap transition-colors text-text-dim hover:bg-panel-raised/70 hover:text-text'
      }
      title={list.length > 0 ? `MCP servers Nova can use · ${tools} tools` : 'MCP servers Nova can use'}
    >
      <Plug size={14} aria-hidden />
      {compact ? <span className="sr-only">MCP</span> : list.length > 0 ? `MCP · ${tools}` : 'MCP'}
      {attention ? <span className="absolute top-1 right-1 size-1.5 rounded-full bg-state-waiting" aria-label="A server needs attention" /> : null}
    </button>
  );
}
