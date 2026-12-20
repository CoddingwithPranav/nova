'use client';

import { useState } from 'react';
import clsx from 'clsx';
import { Check, MessageSquarePlus, Pencil, Trash2, X } from 'lucide-react';
import type { AntigravityAccountDto, AntigravityConversationSummary } from '@homelab/shared';
import { useConfirm } from '@/components/ui/confirm';
import { BrandMark } from '@/components/brand/brand-mark';

/**
 * The left rail: chats, and the accounts they belong to.
 *
 * Rename is an inline input, delete goes through `useConfirm` — which can show
 * what is about to be destroyed. The standalone app used `window.prompt` and
 * `window.confirm` for both; neither can be styled and neither says which chat
 * it is asking about.
 */
export function ConversationRail({
  conversations,
  accounts,
  activeId,
  onSelect,
  onNew,
  onRename,
  onDelete,
}: {
  conversations: AntigravityConversationSummary[];
  accounts: AntigravityAccountDto[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string) => void;
}) {
  const confirm = useConfirm();
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const emailOf = (credentialId: string) =>
    accounts.find((account) => account.id === credentialId)?.email ?? null;

  return (
    <aside className="panel flex h-full w-64 shrink-0 flex-col overflow-hidden max-md:rounded-none max-md:bg-panel">
      <div className="flex h-12 items-center gap-2.5 border-b border-line-bright/30 px-3">
        <span className="rounded-lg border border-line-bright/50 bg-ink p-1">
          <BrandMark id="antigravity" className="size-4" />
        </span>
        <div className="min-w-0">
          <p className="font-display text-sm text-text">Antigravity</p>
          <p className="truncate text-[10px] text-text-faint">
            {accounts.length} {accounts.length === 1 ? 'account' : 'accounts'}
          </p>
        </div>
      </div>

      <button
        type="button"
        onClick={onNew}
        className="m-3 flex h-9 items-center justify-center gap-2 rounded-xl border border-line-bright/50 text-[11px] text-text hover:border-signal hover:text-signal"
      >
        <MessageSquarePlus className="size-3.5" />
        New chat
      </button>

      <p className="eyebrow px-3 pb-1">Chats</p>
      <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
        {conversations.length === 0 && (
          <li className="px-2 py-3 text-[11px] leading-relaxed text-text-faint">
            Nothing yet. Start a chat and it appears here, pinned to the account and model you
            chose.
          </li>
        )}
        {conversations.map((row) => {
          const active = row.id === activeId;
          const isEditing = editing?.id === row.id;
          return (
            <li
              key={row.id}
              className={clsx(
                'group grid grid-cols-[minmax(0,1fr)_auto] items-center rounded-lg',
                active ? 'bg-panel-raised shadow-[inset_3px_0_var(--color-signal)]' : 'hover:bg-panel-raised/70',
              )}
            >
              {isEditing ? (
                <form
                  className="flex items-center gap-1 px-2 py-1.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (editing.title.trim()) onRename(row.id, editing.title.trim());
                    setEditing(null);
                  }}
                >
                  <input
                    autoFocus
                    value={editing.title}
                    onChange={(event) => setEditing({ id: row.id, title: event.target.value })}
                    onKeyDown={(event) => event.key === 'Escape' && setEditing(null)}
                    className="min-w-0 flex-1 rounded-xl border border-signal bg-ink px-1.5 py-0.5 text-xs text-text focus:outline-none"
                  />
                  <button type="submit" className="grid size-7 shrink-0 place-items-center rounded-full text-signal" aria-label="Save">
                    <Check className="size-3" />
                  </button>
                  <button type="button" className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint" aria-label="Cancel" onClick={() => setEditing(null)}>
                    <X className="size-3" />
                  </button>
                </form>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => onSelect(row.id)}
                    className="min-w-0 px-2 py-1.5 text-left"
                  >
                    <span className="block truncate text-xs text-text">{row.title}</span>
                    <span className={clsx('block truncate text-[10px]', row.accountPresent ? 'text-text-faint' : 'text-state-cancelled')}>
                      {emailOf(row.credentialId) ?? (row.accountPresent ? row.credentialId : 'account removed')}
                    </span>
                  </button>
                  <span className="flex opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
                    <button
                      type="button"
                      aria-label="Rename"
                      className="grid size-8 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal"
                      onClick={() => setEditing({ id: row.id, title: row.title })}
                    >
                      <Pencil className="size-3" />
                    </button>
                    <button
                      type="button"
                      aria-label="Delete"
                      className="p-1.5 text-text-faint hover:text-state-failed"
                      onClick={async () => {
                        const ok = await confirm({
                          title: 'Delete this chat?',
                          body: (
                            <>
                              <strong className="text-text">{row.title}</strong> — {row.messageCount}{' '}
                              {row.messageCount === 1 ? 'message' : 'messages'}. This cannot be undone.
                            </>
                          ),
                          confirmLabel: 'Delete',
                          danger: true,
                        });
                        if (ok) onDelete(row.id);
                      }}
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </span>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
