'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { Download, Film, Gauge, KeyRound, MessagesSquare, RotateCcw, UserPlus, Wrench } from 'lucide-react';
import clsx from 'clsx';
import type { AntigravityContentPart, AntigravityMessageDto } from '@homelab/shared';
import { useToast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { ConnectPanel } from '@/components/antigravity/connect-panel';
import { ConversationRail } from '@/components/antigravity/conversation-rail';
import { Transcript } from '@/components/antigravity/transcript';
import { Composer } from '@/components/antigravity/composer';
import { AccessPanel, ConnectAccountPanel, QuotaPanel, ToolCallPanel, ToolsPanel } from '@/components/antigravity/panels';
import { VideoStudio } from '@/components/antigravity/video-studio';
import { useWorkspace, type Effort } from '@/components/antigravity/use-workspace';

const EFFORT_LABELS: Record<Effort, string> = { low: 'Fast', medium: 'Balanced', high: 'Deep' };

export default function AntigravityPage() {
  return (
    <Suspense fallback={null}>
      <Workspace />
    </Suspense>
  );
}

function Workspace() {
  const ws = useWorkspace();
  const toast = useToast();

  const accounts = ws.accounts.data?.data ?? [];
  const models = ws.models.data?.data ?? [];
  const conversation = ws.conversation.data;

  const [accountId, setAccountId] = useState<string>('');
  const [railOpen, setRailOpen] = useState(false);
  const [modelId, setModelId] = useState<string>('');
  const [effort, setEffort] = useState<Effort | null>(null);
  const [webSearch, setWebSearch] = useState(false);
  const [editing, setEditing] = useState<string | undefined>(undefined);
  const [editingMessage, setEditingMessage] = useState<AntigravityMessageDto | null>(null);
  const [panel, setPanel] = useState<'quota' | 'tools' | 'access' | 'video' | 'connect' | null>(null);

  // Seed the selectors from what the lab has, once it arrives. An open
  // conversation pins both; a new one takes the default account and the
  // first model.
  useEffect(() => {
    if (conversation) {
      setAccountId(conversation.credentialId);
      setModelId(conversation.model);
      setEffort(conversation.reasoningEffort);
      return;
    }
    if (!accountId && accounts.length) setAccountId((accounts.find((a) => a.isDefault) ?? accounts[0]!).id);
    if (!modelId && models.length) setModelId(models[0]!.id);
  }, [conversation?.id, accounts.length, models.length]);

  const efforts = useMemo(() => models.find((m) => m.id === modelId)?.reasoningEfforts ?? [], [models, modelId]);
  // An effort the chosen model does not offer resets, silently, to the
  // provider default — the standalone app did the same.
  useEffect(() => { if (effort && !efforts.includes(effort)) setEffort(null); }, [efforts, effort]);

  const modelLabel = models.find((m) => m.id === modelId)?.label ?? modelId ?? 'Antigravity';
  const streaming = ws.live?.status === 'streaming';
  const pinned = Boolean(conversation && conversation.messages.length > 0);
  const options = { webSearch, effort };
  const pendingCall = ws.pendingCall(conversation);

  if (ws.accounts.isPending) return null;
  if (accounts.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="w-full max-w-lg"><ConnectPanel /></div>
      </div>
    );
  }

  const ensureConversation = async (): Promise<string | null> => {
    if (conversation) return conversation.id;
    if (!accountId || !modelId) { toast.error('Pick an account and a model first'); return null; }
    try {
      const created = await ws.create.mutateAsync({ credentialId: accountId, model: modelId, ...(effort ? { reasoningEffort: effort } : {}) });
      return created.id;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not start a chat');
      return null;
    }
  };

  const onSend = async (content: string | AntigravityContentPart[]) => {
    if (editingMessage && conversation) {
      const target = editingMessage;
      setEditingMessage(null);
      await ws.resend(conversation.id, target.id, content, options);
      return;
    }
    const id = await ensureConversation();
    if (id) await ws.send(id, content, options);
  };

  const exportMarkdown = () => {
    if (!conversation) return;
    const lines = [`# ${conversation.title}`, ''];
    for (const m of conversation.messages) {
      if (m.role === 'tool') continue;
      lines.push(`## ${m.role === 'user' ? 'You' : 'Assistant'}`, '');
      lines.push(typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : `![image](${p.image_url.url})`)).join('\n'), '');
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${conversation.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'conversation'}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="relative flex h-full gap-3">
      {/* A narrow screen keeps the chats behind a button, over the transcript. */}
      {railOpen ? <button type="button" aria-label="Close chats" onClick={() => setRailOpen(false)} className="fixed inset-0 z-30 bg-ink/70 md:hidden" /> : null}
      <div className={railOpen ? 'fixed inset-y-0 left-0 z-40 flex md:static md:z-auto' : 'hidden md:flex'}>
        <ConversationRail
          conversations={ws.conversations.data?.data ?? []}
          accounts={accounts}
          activeId={ws.activeId}
          onSelect={(id) => { ws.select(id); setRailOpen(false); }}
          onNew={() => { ws.select(null); setEditingMessage(null); setRailOpen(false); }}
          onRename={(id, title) => ws.rename.mutate({ id, title }, { onError: (e) => toast.error(e.message) })}
          onDelete={(id) => ws.remove.mutate(id, { onError: (e) => toast.error(e.message) })}
        />
      </div>

      <section className="panel grid min-w-0 flex-1 grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden">
        <header className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-line-bright/30 px-3 py-1.5 sm:px-6">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5">
            <IconButton label="Chats" className="md:hidden" onClick={() => setRailOpen(true)}><MessagesSquare className="size-4" /></IconButton>
            <Selector label="Account" value={accountId} disabled={pinned} onChange={setAccountId}
              options={accounts.filter((a) => a.enabled).map((a) => ({ value: a.id, label: a.email ?? a.id }))} />
            <Selector label="Model" value={modelId} disabled={pinned} onChange={setModelId}
              options={models.map((m) => ({ value: m.id, label: m.label }))} />
            {efforts.length > 0 && (
              <Selector label="Reasoning" value={effort ?? 'medium'} onChange={(v) => setEffort(v === 'medium' ? null : (v as Effort))}
                options={efforts.map((e) => ({ value: e, label: EFFORT_LABELS[e] }))} />
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {conversation && conversation.messages.length > 0 && (
              <>
                <IconButton label="Regenerate" disabled={streaming} onClick={() => ws.regenerate(conversation.id, options)}><RotateCcw className="size-4" /></IconButton>
                <IconButton label="Export as Markdown" onClick={exportMarkdown}><Download className="size-4" /></IconButton>
              </>
            )}
            <IconButton label="Add a Google account" onClick={() => setPanel('connect')}><UserPlus className="size-4" /></IconButton>
            <IconButton label="Scene video" onClick={() => setPanel('video')}><Film className="size-4" /></IconButton>
            <IconButton label="Function declarations" active={ws.tools.length > 0} onClick={() => setPanel('tools')}><Wrench className="size-4" /></IconButton>
            <IconButton label="Accounts and quota" onClick={() => setPanel('quota')}><Gauge className="size-4" /></IconButton>
            <IconButton label="API access" onClick={() => setPanel('access')}><KeyRound className="size-4" /></IconButton>
          </div>
        </header>

        <div className="min-h-0 overflow-y-auto">
          {conversation || ws.live ? (
            <Transcript conversation={conversation ?? null} live={ws.live} modelLabel={modelLabel}
              onEditUser={(m) => { setEditingMessage(m); setEditing(typeof m.content === 'string' ? m.content : m.content.filter((p) => p.type === 'text').map((p) => (p.type === 'text' ? p.text : '')).join('\n')); }} />
          ) : (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center">
              <h1 className="font-display text-2xl text-text">What are we building?</h1>
              <p className="mt-2 text-sm text-text-dim">{modelLabel} is ready. Your first message starts the chat.</p>
            </div>
          )}
        </div>

        <div>
          {pendingCall && conversation && (
            <div className="px-4 sm:px-6"><ToolCallPanel call={pendingCall} busy={streaming} onSubmit={(result) => ws.submitToolResult(conversation.id, pendingCall, result, options)} /></div>
          )}
          {editingMessage && (
            <p className="mx-auto mb-1 flex w-full max-w-3xl items-center justify-between px-4 text-[11px] text-text-dim sm:px-6">
              Editing your last message — sending replaces it and everything after.
              <Button variant="ghost" size="sm" onClick={() => setEditingMessage(null)}>Cancel</Button>
            </p>
          )}
          <Composer
            disabled={!accountId || !modelId}
            streaming={streaming}
            webSearch={webSearch}
            onToggleWebSearch={() => setWebSearch((v) => !v)}
            onSend={onSend}
            onStop={ws.stop}
            initial={editing}
            onClearInitial={() => setEditing(undefined)}
          />
        </div>
      </section>

      <QuotaPanel open={panel === 'quota'} onClose={() => setPanel(null)} accounts={accounts} onAdd={() => setPanel('connect')} />
      <ConnectAccountPanel open={panel === 'connect'} onClose={() => setPanel(null)} />
      <ToolsPanel open={panel === 'tools'} onClose={() => setPanel(null)} tools={ws.tools} onSave={ws.saveTools} />
      <AccessPanel open={panel === 'access'} onClose={() => setPanel(null)} />
      <VideoStudio open={panel === 'video'} onClose={() => setPanel(null)} />
    </div>
  );
}

function Selector({ label, value, options, disabled, onChange }: { label: string; value: string; options: { value: string; label: string }[]; disabled?: boolean; onChange: (value: string) => void }) {
  return (
    <label className="flex min-w-0 flex-col">
      <span className="eyebrow">{label}</span>
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} className="max-w-56 truncate bg-transparent font-display text-xs font-medium text-text focus:outline-none disabled:opacity-70">
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

function IconButton({ label, active, disabled, onClick, className, children }: { label: string; active?: boolean; disabled?: boolean; onClick: () => void; className?: string; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick}
      className={clsx('grid size-9 place-items-center rounded-full transition-colors disabled:opacity-40', active ? 'bg-signal/15 text-signal' : 'text-text-dim hover:bg-panel-raised/70 hover:text-text', className)}>
      {children}
    </button>
  );
}
