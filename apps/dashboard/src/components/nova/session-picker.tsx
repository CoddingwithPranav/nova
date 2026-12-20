'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Check, ChevronDown, CircleUser, Plus } from 'lucide-react';
import type { AntigravityReadiness } from '@homelab/shared';
import { api } from '@/lib/api';
import { useNovaContext } from './nova-provider';

/**
 * Which Antigravity account and model Nova talks on.
 *
 * Movable at any time: the transcript is resent whole every turn, so the next
 * turn simply runs on the new pair (the API drops thought signatures another
 * model wrote). Before a conversation exists the pick is remembered for the
 * next one. The chip also says when the fallback ladder answered on a model
 * other than the one asked — otherwise a switch to Claude that quietly came
 * back from Gemini reads as the switch not working.
 */
export function SessionPicker({ compact = false, drop = 'down' }: { compact?: boolean; drop?: 'down' | 'up' } = {}) {
  const nova = useNovaContext();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const accounts = nova.accounts.data?.data ?? [];
  const models = (nova.models.data?.data ?? []).filter((model) => model.agentic);
  const conversation = nova.conversation.data;

  const accountId =
    conversation?.credentialId ??
    nova.preferred.credentialId ??
    nova.accounts.data?.recommendedAccountId ??
    accounts.find((entry) => entry.ready)?.id ??
    null;
  const modelId = conversation?.model ?? nova.preferred.model ?? models[0]?.id ?? null;

  const account = accounts.find((entry) => entry.id === accountId);
  const model = models.find((entry) => entry.id === modelId);

  // The last model that actually answered, when it is not the one asked.
  const lastAnswer = [...(conversation?.messages ?? [])]
    .reverse()
    .find((message) => message.role === 'assistant' && message.model);
  const walked = lastAnswer?.model && modelId && lastAnswer.model !== modelId ? lastAnswer.model : null;

  const move = useMutation({
    mutationFn: (changes: { credentialId?: string; model?: string }) =>
      api.nova.patchConversation(conversation!.id, changes),
    onSuccess: (updated) => {
      queryClient.setQueryData(['nova', 'conversation', updated.id], updated);
      void queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] });
      nova.setNotice(null);
    },
    onError: (cause) => nova.setNotice(cause instanceof Error ? cause.message : 'Could not switch.'),
  });

  const choose = (changes: { credentialId?: string; model?: string }) => {
    nova.setPreferred({
      credentialId: changes.credentialId ?? accountId,
      model: changes.model ?? modelId,
    });
    if (conversation) move.mutate(changes);
  };

  useEffect(() => {
    if (!open) return;
    // Readiness moves by the minute — a cooldown lapses, a quota refills.
    void nova.accounts.refetch();
    const onDown = (event: PointerEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [open]);

  const startFresh = async () => {
    if (!accountId || !modelId) return;
    const id = await nova.startOn({ credentialId: accountId, model: modelId });
    if (id) setOpen(false);
  };

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="dialog"
        className="flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium whitespace-nowrap transition-colors max-w-72 text-text-dim hover:bg-panel-raised/70 hover:text-text"
        title={
          walked
            ? `Asked ${modelId}; the last reply came from ${walked}`
            : `${model?.label ?? modelId ?? 'No model'} on ${account ? shortAccount(account) : 'no account'} — change the account or model`
        }
      >
        <CircleUser size={14} aria-hidden className={clsx(account && !account.ready && 'text-state-failed')} />
        {compact ? (
          <span className="truncate">{prettyModel(model?.label ?? modelId ?? 'Model')}</span>
        ) : (
          <span className="truncate">
            {model?.label ?? modelId ?? 'Model'}
            <span className="text-text-faint"> · {account ? shortAccount(account) : 'no account'}</span>
          </span>
        )}
        {walked ? <span className="shrink-0 text-state-waiting">↳ {walked}</span> : null}
        <ChevronDown size={12} className={clsx('shrink-0 transition-transform', open && 'rotate-180')} aria-hidden />
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Account and model"
          className={clsx('absolute z-50 w-[min(20rem,calc(100vw-1.5rem))]', drop === 'up' ? 'right-0 bottom-full mb-2' : 'top-full left-0 mt-2', ' overflow-hidden rounded-[20px] border border-line-bright/60 bg-ink p-1.5 text-left shadow-[0_18px_48px_-12px_rgb(0_0_0/0.55)]')}
        >
          <Heading>Account</Heading>
          {accounts.length === 0 ? (
            <p className="px-3 py-2 text-xs text-text-faint">
              No Antigravity account is connected. Add one on the Antigravity page.
            </p>
          ) : (
            accounts.map((entry) => (
              <Row
                key={entry.id}
                on={entry.id === accountId}
                disabled={move.isPending}
                onClick={() => choose({ credentialId: entry.id })}
                title={entry.email ?? entry.id}
                detail={accountState(entry)}
                warn={!entry.ready}
              />
            ))
          )}

          <Heading>Model</Heading>
          <div className="max-h-56 overflow-y-auto">
            {models.map((entry) => (
              <Row
                key={entry.id}
                on={entry.id === modelId}
                disabled={move.isPending}
                onClick={() => choose({ model: entry.id })}
                title={entry.label}
                detail={entry.id}
              />
            ))}
          </div>

          <div className="mt-1 border-t border-line pt-1">
            <p className="px-3 py-1.5 text-[11px] text-text-faint">
              {conversation
                ? 'A switch applies from the next message; the conversation carries over.'
                : 'The next conversation starts on this pair.'}
            </p>
            {conversation ? (
              <button
                type="button"
                onClick={() => void startFresh()}
                disabled={!accountId || !modelId || nova.create.isPending}
                className="flex w-full items-center gap-2 rounded-sm px-3 py-2 text-left text-sm text-text hover:bg-panel-raised/70 disabled:opacity-50"
              >
                <Plus size={13} aria-hidden className="text-signal" />
                New conversation on this account
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Heading({ children }: { children: string }) {
  return (
    <p className="px-3 pt-2 pb-1 text-[9px] font-semibold uppercase tracking-wide text-text-faint">
      {children}
    </p>
  );
}

function Row({
  on,
  title,
  detail,
  warn,
  disabled,
  onClick,
}: {
  on: boolean;
  title: string;
  detail: string;
  warn?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={on}
      disabled={disabled}
      onClick={onClick}
      className={clsx(
        'flex w-full items-center gap-2 rounded-sm px-3 py-1.5 text-left disabled:opacity-60',
        on ? 'bg-panel-raised' : 'hover:bg-panel-raised/70',
      )}
    >
      <span className="flex size-3.5 shrink-0 items-center justify-center text-signal" aria-hidden>
        {on ? <Check size={13} /> : null}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-sm text-text">{title}</span>
        <span className={clsx('block truncate text-xs', warn ? 'text-state-failed' : 'text-text-faint')}>
          {detail}
        </span>
      </span>
    </button>
  );
}

function shortAccount(account: AntigravityReadiness): string {
  return account.email?.split('@')[0] ?? account.id.slice(0, 8);
}

function accountState(account: AntigravityReadiness): string {
  if (account.ready) return 'Ready';
  if (account.cooldownUntil && account.cooldownUntil > Date.now()) {
    const minutes = Math.ceil((account.cooldownUntil - Date.now()) / 60_000);
    return `Cooling — back in ${minutes} min`;
  }
  return account.error ?? 'Not ready';
}

/** "antigravity-gemini-3.8-flash" → "Gemini 3.8 Flash": the name, without the transport. */
function prettyModel(name: string): string {
  return name
    .replace(/^antigravity-/i, '')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => (/^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}
