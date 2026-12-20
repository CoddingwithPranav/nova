'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import clsx from 'clsx';
import { Link as LinkIcon, Loader2, Paperclip, Search, Send, Square, X } from 'lucide-react';
import type { AntigravityContentPart } from '@homelab/shared';
import { api, ApiError } from '@/lib/api';
import { useToast } from '@/components/ui/toast';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { AssetPicker } from '@/components/fields/asset-picker';

interface Attachment {
  artifactId: string;
  name: string;
}

/**
 * The composer. Enter sends, Shift+Enter breaks a line.
 *
 * An attached picture is an ordinary artifact, chosen from the lab's own
 * library through the same picker every node's file field uses (which is
 * also where a fresh upload goes in, with every guard `POST /artifacts/upload`
 * already has) — and travels in the message as `artifact:<id>`.
 * A URL goes through the guarded import route. Neither the browser nor the
 * transcript ever holds base64; that happens once, at the provider boundary.
 */
export function Composer({
  disabled,
  streaming,
  webSearch,
  onToggleWebSearch,
  onSend,
  onStop,
  initial,
  onClearInitial,
}: {
  disabled: boolean;
  streaming: boolean;
  webSearch: boolean;
  onToggleWebSearch: () => void;
  onSend: (content: string | AntigravityContentPart[]) => void;
  onStop: () => void;
  /** Text to prefill — set when the operator edits their last turn. */
  initial?: string;
  onClearInitial?: () => void;
}) {
  const toast = useToast();
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [askUrl, setAskUrl] = useState(false);
  // The paperclip opens the lab's own file library — the same picker every
  // node's file field uses, MinIO first and the browser's dialog from inside it.
  const [pickerOpen, setPickerOpen] = useState(false);
  const [url, setUrl] = useState('');
  const textarea = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (initial !== undefined) {
      setDraft(initial);
      textarea.current?.focus();
      onClearInitial?.();
    }
  }, [initial]);

  useEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  const canSend = !disabled && !streaming && (draft.trim() !== '' || attachments.length > 0);

  const submit = () => {
    if (!canSend) return;
    const text = draft.trim();
    const content: string | AntigravityContentPart[] = attachments.length
      ? [
          ...(text ? [{ type: 'text' as const, text }] : []),
          ...attachments.map((a) => ({ type: 'image_url' as const, image_url: { url: `artifact:${a.artifactId}` } })),
        ]
      : text;
    onSend(content);
    setDraft('');
    setAttachments([]);
  };

  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  const importUrl = async () => {
    const target = url.trim();
    if (!target) return;
    setUploading(true);
    try {
      const stored = await api.antigravity.importImage(target);
      setAttachments((current) => [...current, { artifactId: stored.artifactId, name: target.split('/').pop() || 'image' }]);
      setAskUrl(false);
      setUrl('');
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : 'That image could not be fetched');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="px-4 pb-4 pt-2 sm:px-6">
      <div
        className={clsx(
          'mx-auto grid w-full max-w-3xl grid-cols-[minmax(0,1fr)_auto_auto_auto_auto] items-end gap-2 rounded-panel border bg-panel p-2 pl-4 transition-colors',
          'focus-within:border-signal',
          disabled ? 'border-line opacity-60' : 'border-line-bright',
        )}
      >
        {attachments.length > 0 && (
          <div className="col-span-full flex gap-2 overflow-x-auto pb-1">
            {attachments.map((a) => (
              <span key={a.artifactId} className="flex h-10 items-center gap-2 rounded-xl border border-line-bright/50 bg-panel-raised pr-1">
                <img src={api.artifacts.contentUrl(a.artifactId)} alt="" className="size-10 object-cover" />
                <span className="max-w-32 truncate text-[10px] text-text-dim">{a.name}</span>
                <button type="button" aria-label="Remove" onClick={() => setAttachments((c) => c.filter((x) => x.artifactId !== a.artifactId))} className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-text">
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={textarea}
          value={draft}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKey}
          rows={1}
          placeholder={disabled ? 'Pick an account and a model to start' : 'Ask Antigravity…'}
          className="min-h-9 max-h-40 resize-none bg-transparent py-2 text-sm leading-relaxed text-text placeholder:text-text-faint focus:outline-none"
        />
        <IconButton label="Attach image" disabled={disabled || uploading} onClick={() => setPickerOpen(true)}>
          {uploading ? <Loader2 className="size-4 animate-spin" /> : <Paperclip className="size-4" />}
        </IconButton>
        <IconButton label="Attach from URL" disabled={disabled || uploading} onClick={() => setAskUrl(true)}>
          <LinkIcon className="size-4" />
        </IconButton>
        <IconButton label="Web search" pressed={webSearch} disabled={disabled} onClick={onToggleWebSearch}>
          <Search className="size-4" />
        </IconButton>
        {streaming ? (
          <button type="button" aria-label="Stop" onClick={onStop} className="grid size-10 place-items-center rounded-full bg-state-failed text-ink">
            <Square className="size-4" />
          </button>
        ) : (
          <button type="button" aria-label="Send" disabled={!canSend} onClick={submit} className="grid size-10 place-items-center rounded-full bg-text text-ink transition-colors hover:bg-signal disabled:bg-panel-raised disabled:text-text-faint">
            <Send className="size-4" />
          </button>
        )}
      </div>
      <p className="mt-2 text-center text-[10px] text-text-faint">
        Unofficial Antigravity client on a personal Google account. Verify important output.
      </p>

      <Modal open={askUrl} onClose={() => setAskUrl(false)} title="Attach an image by URL" size="sm"
        footer={<><Button variant="ghost" onClick={() => setAskUrl(false)}>Cancel</Button><Button variant="primary" disabled={!url.trim() || uploading} onClick={importUrl}>Fetch</Button></>}>
        <p className="mb-2 text-xs text-text-dim">Fetched through the lab&apos;s guarded client: private addresses, oversized bodies and anything that is not a PNG, JPEG, GIF or WebP are refused.</p>
        <input autoFocus value={url} onChange={(event) => setUrl(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && importUrl()} placeholder="https://…" className="w-full rounded-xl border border-line-bright/50 bg-ink px-2.5 py-1.5 text-[11px] text-text focus:border-signal focus:outline-none" />
      </Modal>
      <AssetPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        acceptedKinds={['IMAGE']}
        title="Attach an image"
        onSelect={(artifact) => {
          setAttachments((current) =>
            current.some((a) => a.artifactId === artifact.id) ? current : [...current, { artifactId: artifact.id, name: artifact.filename }],
          );
          setPickerOpen(false);
        }}
      />
    </div>
  );
}

function IconButton({ label, pressed, disabled, onClick, children }: { label: string; pressed?: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={clsx(
        'grid size-10 place-items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-40',
        pressed ? 'border-signal bg-signal/15 text-signal' : 'border-transparent text-text-dim hover:bg-panel-raised/70 hover:text-signal',
      )}
    >
      {children}
    </button>
  );
}
