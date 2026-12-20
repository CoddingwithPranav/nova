'use client';

import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { Bot, Check, Copy, Pencil } from 'lucide-react';
import type { AntigravityContentPart, AntigravityConversationDto, AntigravityMessageDto } from '@homelab/shared';
import { api } from '@/lib/api';
import type { LiveTurn } from './use-workspace';
import { Markdown } from '../ui/markdown';

function partsOf(content: string | AntigravityContentPart[]) {
  return typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
}

function imageSrc(url: string): string {
  return url.startsWith('artifact:') ? api.artifacts.contentUrl(url.slice('artifact:'.length)) : url;
}

export function Transcript({
  conversation,
  live,
  modelLabel,
  onEditUser,
}: {
  /** Null while a brand-new chat's first turn is in flight and its query has not answered yet. */
  conversation: AntigravityConversationDto | null;
  live: LiveTurn | null;
  modelLabel: string;
  onEditUser: (message: AntigravityMessageDto) => void;
}) {
  const bottom = useRef<HTMLDivElement>(null);
  const messages = (conversation?.messages ?? []).filter((m) => m.role !== 'tool');
  const lastUser = [...(conversation?.messages ?? [])].reverse().find((m) => m.role === 'user');

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, live?.text.length, live?.user]);

  if (messages.length === 0 && !live) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center">
        <span className="mb-5 grid size-14 place-items-center bg-text text-ink shadow-[9px_9px_0_var(--color-signal)]">
          <Bot className="size-6" />
        </span>
        <h1 className="font-display text-2xl text-text">What are we building?</h1>
        <p className="mt-2 text-sm text-text-dim">{modelLabel} is ready.</p>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6">
      {messages.map((message) => (
        <Message
          key={message.id}
          message={message}
          modelLabel={modelLabel}
          editable={message.id === lastUser?.id && !live}
          onEdit={() => onEditUser(message)}
        />
      ))}
      {live?.user != null && <UserTurn content={live.user} />}
      {live && <LiveMessage live={live} modelLabel={modelLabel} />}
      <div ref={bottom} />
    </div>
  );
}

function Message({
  message,
  modelLabel,
  editable,
  onEdit,
}: {
  message: AntigravityMessageDto;
  modelLabel: string;
  editable: boolean;
  onEdit: () => void;
}) {
  const parts = partsOf(message.content);
  const text = parts.filter((p) => p.type === 'text').map((p) => (p.type === 'text' ? p.text : '')).join('\n');

  return (
    <article className="group relative grid grid-cols-[6rem_minmax(0,1fr)_2rem] gap-4 border-b border-line py-5 max-sm:grid-cols-[1fr_2rem]">
      <p
        className={clsx(
          'text-[11px] font-semibold uppercase tracking-wide max-sm:col-span-2',
          message.role === 'assistant' ? 'text-signal' : 'text-text-dim',
        )}
      >
        {message.role === 'assistant' ? modelLabel : 'You'}
      </p>
      <div
        className={clsx(
          'min-w-0 text-[15px] leading-relaxed text-text max-sm:col-span-2',
          // The operator's own words are shown exactly as typed; only the
          // model's side is markdown.
          message.role === 'user' && 'whitespace-pre-wrap',
        )}
      >
        {parts.map((part, index) =>
          part.type === 'text' ? (
            message.role === 'assistant' ? (
              <Markdown key={index}>{part.text}</Markdown>
            ) : (
              <span key={index} className="block font-medium">
                {part.text}
              </span>
            )
          ) : (
            <img
              key={index}
              src={imageSrc(part.image_url.url)}
              alt=""
              className="mt-2 block max-h-80 w-full max-w-sm rounded-2xl border border-line-bright/50 bg-panel-raised object-contain object-left"
            />
          ),
        )}
        {message.toolCalls && message.toolCalls.length > 0 && (
          <div className="mt-2 space-y-1">
            {message.toolCalls.map((call) => (
              <p key={call.id} className="rounded-lg border border-line-bright/50 bg-panel-raised px-2 py-1 text-[11px] text-text-dim">
                <span className="text-signal">{call.function.name}</span>({call.function.arguments})
              </p>
            ))}
          </div>
        )}
        {message.status === 'stopped' && (
          <span className="mt-2 inline-block border border-line px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-text-faint">
            Stopped
          </span>
        )}
      </div>
      <span className="flex flex-col items-end gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 max-sm:absolute max-sm:right-0 max-sm:top-4 max-sm:opacity-100">
        <CopyButton text={text} />
        {editable && (
          <button type="button" aria-label="Edit and resend" onClick={onEdit} className="grid size-8 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal">
            <Pencil className="size-3.5" />
          </button>
        )}
      </span>
    </article>
  );
}

/** The message just sent, shown before the server has stored it. */
function UserTurn({ content }: { content: string | AntigravityContentPart[] }) {
  return (
    <article className="grid grid-cols-[6rem_minmax(0,1fr)_2rem] gap-4 border-b border-line py-5 max-sm:grid-cols-[1fr_2rem]">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-text-dim max-sm:col-span-2">You</p>
      <div className="min-w-0 whitespace-pre-wrap text-[15px] leading-relaxed text-text max-sm:col-span-2">
        {partsOf(content).map((part, index) =>
          part.type === 'text' ? (
            <span key={index} className="block font-medium">{part.text}</span>
          ) : (
            <img
              key={index}
              src={imageSrc(part.image_url.url)}
              alt=""
              className="mt-2 block max-h-80 w-full max-w-sm rounded-2xl border border-line-bright/50 bg-panel-raised object-contain object-left"
            />
          ),
        )}
      </div>
    </article>
  );
}

function LiveMessage({ live, modelLabel }: { live: LiveTurn; modelLabel: string }) {
  return (
    <article className="grid grid-cols-[6rem_minmax(0,1fr)_2rem] gap-4 border-b border-line py-5 max-sm:grid-cols-1">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-signal">{modelLabel}</p>
      <div className="min-w-0 text-[15px] leading-relaxed text-text">
        {live.thoughts && (
          <details className="mb-2 rounded-2xl border border-line-bright/50 bg-panel-raised px-2 py-1 text-xs text-text-dim">
            <summary className="cursor-pointer text-[10px] uppercase tracking-wide">Reasoning</summary>
            <p className="mt-1 whitespace-pre-wrap">{live.thoughts}</p>
          </details>
        )}
        {live.text ? (
          <Markdown>{live.text}</Markdown>
        ) : live.status === 'streaming' ? (
          <Typing />
        ) : null}
        {live.toolCalls && (
          <div className="mt-2 space-y-1">
            {live.toolCalls.map((call) => (
              <p key={call.id} className="rounded-lg border border-line-bright/50 bg-panel-raised px-2 py-1 text-[11px] text-text-dim">
                <span className="text-signal">{call.function.name}</span>({call.function.arguments})
              </p>
            ))}
          </div>
        )}
        {live.status === 'error' && (
          <p className="mt-2 border-l-2 border-state-failed pl-2 text-xs text-state-failed">{live.error}</p>
        )}
      </div>
    </article>
  );
}

function Typing() {
  return (
    <span className="inline-flex min-h-6 items-center gap-1" aria-label="Thinking">
      {[0, 130, 260].map((delay) => (
        <i
          key={delay}
          className="size-1.5 rounded-full bg-text-dim pulse"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label="Copy"
      className="grid size-8 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        } catch {
          // Clipboard blocked; nothing to say.
        }
      }}
    >
      {copied ? <Check className="size-3.5 text-state-completed" /> : <Copy className="size-3.5" />}
    </button>
  );
}
