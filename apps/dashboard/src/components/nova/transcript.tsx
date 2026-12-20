'use client';

import { memo, useEffect, useMemo, useRef } from 'react';
import clsx from 'clsx';
import { Check, CircleSlash, Loader2, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { storedHoldsTurn, type NovaConversationDto, type NovaMessageDto } from '@homelab/shared';
import { Markdown } from '../ui/markdown';
import type { LiveCall, LiveTurn } from './use-nova';

/**
 * The conversation, as it happened.
 *
 * Tool calls are shown as their own line rather than folded into the answer,
 * because what Nova *did* is usually more interesting than what it said about
 * it — a run that started is a fact, and a sentence claiming one is not.
 */
export function Transcript({
  conversation,
  live,
  gate,
}: {
  conversation: NovaConversationDto | undefined;
  live: LiveTurn | null;
  /** A card the turn is blocked on, shown where the conversation is at. */
  gate?: ReactNode;
}) {
  const endRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  // Follows the conversation only while the reader is at the bottom, and at
  // most once a frame: a smooth scroll restarted on every token was jitter,
  // and yanking someone who scrolled up to read back down was worse.
  useEffect(() => {
    if (!pinnedRef.current) return;
    const frame = requestAnimationFrame(() => endRef.current?.scrollIntoView({ block: 'end' }));
    return () => cancelAnimationFrame(frame);
  }, [conversation?.messages.length, live?.text, live?.calls.length, Boolean(gate)]);

  const stored = conversation?.messages ?? [];
  // The moment the stored copy holds a finished turn, it is what is shown —
  // in the same render, so there is never a frame with neither.
  const liveShown =
    live && !(live.status !== 'streaming' && storedHoldsTurn(stored, live)) ? live : null;
  // While a turn streams the optimistic copy is the truth on screen, so the
  // stored tail it duplicates is hidden rather than shown twice — but only
  // once that tail exists. A spoken question reaches the page before the
  // server has stored it, and cutting at the last stored question then cut
  // the *previous* exchange: it vanished while Nova worked and came back
  // when she answered. A follow-up has no question of its own, so nothing
  // stored belongs to it until it is settled and the live copy is gone.
  const shown = liveShown && !liveShown.followUp ? withoutLiveCopy(stored, liveShown) : stored;
  const groups = useMemo(() => groupStored(shown), [shown]);

  return (
    <div
      ref={scrollerRef}
      onScroll={(event) => {
        const box = event.currentTarget;
        pinnedRef.current = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      }}
      className="flex-1 overflow-y-auto px-4 py-6 sm:px-6"
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-5">
        {shown.length === 0 && !liveShown ? <Empty /> : null}

        {groups.map((group) =>
          group.kind === 'tools' ? (
            <UsedLine key={group.key} names={group.names} />
          ) : (
            <StoredMessage key={group.message.id} message={group.message} />
          ),
        )}

        {liveShown ? <LiveMessage live={liveShown} /> : null}

        {gate}

        <div ref={endRef} />
      </div>
    </div>
  );
}

function Empty() {
  return (
    <div className="mt-16 text-center text-sm text-text-faint">
      <p className="mb-4 font-display text-base text-text-dim">
        Ask Nova to look at the lab, or to make something.
      </p>
      <ul className="inline-flex flex-col gap-1.5 text-left">
        <li>&ldquo;What failed last night?&rdquo;</li>
        <li>&ldquo;How did the last five posts do?&rdquo;</li>
        <li>&ldquo;Which tool adds captions to a video?&rdquo;</li>
        <li>&ldquo;Build me a workflow that writes and publishes a short.&rdquo;</li>
      </ul>
    </div>
  );
}

/** Memoised: a stored message never changes, and re-parsing its markdown on every token was most of a turn's cost. */
const StoredMessage = memo(function StoredMessage({ message }: { message: NovaMessageDto }) {
  if (message.role === 'user') return <UserBubble text={message.content ?? ''} />;

  // A stored tool turn is the raw result the model saw. The page already
  // showed a summary of it live; repeating the JSON would bury the answer.
  if (message.role === 'tool') return null;

  const calls = message.toolCalls ?? [];

  return (
    <div className="chat-in flex flex-col gap-2">
      {calls.length > 0 ? <UsedLine names={calls.map((call) => call.function.name)} /> : null}
      {message.content ? <Answer text={message.content} /> : null}
      {message.status !== 'complete' ? <Unfinished status={message.status} /> : null}
    </div>
  );
});

function LiveMessage({ live }: { live: LiveTurn }) {
  return (
    <>
      {live.followUp ? null : <UserBubble text={live.user} />}
      <div className="flex flex-col gap-3">
        {/* What she is doing, as one small card: a step per line, each with its state. */}
        {live.calls.length > 0 ? (
          <div className="chat-in w-fit max-w-full space-y-1.5 rounded-2xl border border-line-bright/30 bg-panel/50 px-3.5 py-3">
            {collapseCalls(live.calls).map(({ call, count }) => (
              <ToolLine key={call.callId} call={call} count={count} />
            ))}
          </div>
        ) : null}

        {live.text ? <Answer text={live.text} /> : null}

        {live.status === 'streaming' && !live.text && live.calls.length === 0 ? (
          <div className="chat-in flex items-center gap-2.5 text-[13px] text-text-dim" role="status">
            <span className="dot-wave flex gap-1" aria-hidden>
              <span className="size-1.5 rounded-full bg-signal" />
              <span className="size-1.5 rounded-full bg-signal" />
              <span className="size-1.5 rounded-full bg-signal" />
            </span>
            Thinking
          </div>
        ) : null}

        {live.status === 'error' ? (
          <div className="chat-in flex items-start gap-2 rounded-2xl border border-state-failed/30 bg-state-failed/8 px-4 py-3 text-[13px] text-state-failed">
            <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{live.error}</span>
          </div>
        ) : null}

        {live.status === 'stopped' || live.status === 'max_iterations' ? (
          <Unfinished status={live.status} />
        ) : null}
      </div>
    </>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="chat-in max-w-[85%] self-end rounded-[20px] rounded-br-md border border-signal/25 bg-signal/12 px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap text-text">
      {text}
    </div>
  );
}

/**
 * Nova's reply, as the markdown it actually is.
 *
 * The same renderer the Antigravity workspace uses, for the same reason: a
 * model that writes a table wrote a wall of pipes here. Only the assistant
 * side — `UserBubble` stays plain, because a person who types an asterisk
 * meant an asterisk.
 */
function Answer({ text }: { text: string }) {
  return <Markdown>{text}</Markdown>;
}

/**
 * One tool call, one line.
 *
 * The summary is written server-side by the toolbox, which is the only place
 * that knows what a call's arguments mean — the page would otherwise be
 * re-deriving "checking run cm3x…" from raw JSON.
 */
/**
 * Takes only the fields it draws, not a whole `LiveCall`.
 *
 * A stored message's tool call has no timing — it is history, and the trace
 * lane that needs `startedAt` only ever draws the live turn. Widening this to
 * `LiveCall` would mean inventing a timestamp for every replayed call purely to
 * satisfy a type.
 */
function ToolLine({
  call,
  count = 1,
}: {
  call: Pick<LiveCall, 'name' | 'summary' | 'status' | 'result'>;
  count?: number;
}) {
  return (
    <div
      className={clsx(
        'flex min-w-0 items-center gap-2.5 text-[13px]',
        call.status === 'running' && 'text-text',
        call.status === 'ok' && 'text-text-dim',
        call.status === 'failed' && 'text-state-failed',
        call.status === 'declined' && 'text-text-faint',
      )}
      title={call.result ? `${call.summary}\n${call.result}` : call.summary}
    >
      <span
        className={clsx(
          'grid size-5 shrink-0 place-items-center rounded-full',
          call.status === 'running' && 'bg-state-running/15 text-state-running',
          call.status === 'ok' && 'bg-state-completed/15 text-state-completed',
          call.status === 'declined' && 'bg-panel-raised text-text-faint',
          call.status === 'failed' && 'bg-state-failed/15 text-state-failed',
        )}
      >
        {call.status === 'running' ? (
          <Loader2 className="size-3 animate-spin" />
        ) : call.status === 'ok' ? (
          <Check className="size-3" strokeWidth={2.5} />
        ) : call.status === 'declined' ? (
          <CircleSlash className="size-3" />
        ) : (
          <TriangleAlert className="size-3" />
        )}
      </span>
      <span className="truncate">{humanizeSummary(call.summary)}</span>
      {count > 1 ? <span className="tabular shrink-0 rounded-full bg-panel-raised px-1.5 text-[11px] text-text-faint">×{count}</span> : null}
      {call.status === 'failed' && call.result ? (
        <span className="truncate opacity-80">— {call.result}</span>
      ) : null}
    </div>
  );
}

/** What a finished turn used, in one faint line. The detail was live; history needs the gist. */
function UsedLine({ names }: { names: string[] }) {
  const counted: { name: string; count: number }[] = [];
  for (const name of names) {
    const last = counted.at(-1);
    if (last?.name === name) last.count += 1;
    else counted.push({ name, count: 1 });
  }
  return (
    <p className="truncate text-xs text-text-faint">
      Used{' '}
      {counted
        .map((entry) => (entry.count > 1 ? `${entry.name} ×${entry.count}` : entry.name))
        .join(', ')}
    </p>
  );
}

/** Consecutive calls that say the same thing are one line. */
function collapseCalls(calls: LiveCall[]): { call: LiveCall; count: number }[] {
  const out: { call: LiveCall; count: number }[] = [];
  for (const call of calls) {
    const last = out.at(-1);
    if (last && last.call.summary === call.summary) {
      last.call = call;
      last.count += 1;
    } else {
      out.push({ call, count: 1 });
    }
  }
  return out;
}

type StoredGroup =
  { kind: 'message'; message: NovaMessageDto } | { kind: 'tools'; key: string; names: string[] };

/**
 * Runs of assistant messages that only called tools, merged into one line.
 *
 * A loop iteration is one stored message, so a turn that polled five times
 * was five rows of tool names before the answer.
 */
function groupStored(messages: NovaMessageDto[]): StoredGroup[] {
  const out: StoredGroup[] = [];
  for (const message of messages) {
    if (message.role === 'tool') continue;
    const onlyTools =
      message.role === 'assistant' && !message.content && (message.toolCalls?.length ?? 0) > 0;
    if (onlyTools) {
      const names = message.toolCalls!.map((call) => call.function.name);
      const last = out.at(-1);
      if (last?.kind === 'tools') last.names.push(...names);
      else out.push({ kind: 'tools', key: message.id, names });
      continue;
    }
    out.push({ kind: 'message', message });
  }
  return out;
}

/**
 * A turn that did not finish, said plainly.
 *
 * `max_iterations` is deliberately not phrased as success: the model was still
 * working when the cap stopped it, and a tidy-looking answer would hide a loop
 * that never converged.
 */
function Unfinished({ status }: { status: string }) {
  return (
    <div className="text-xs text-text-faint">
      {status === 'max_iterations'
        ? 'Nova was still working when it reached its step limit. Ask it to carry on.'
        : 'Stopped.'}
    </div>
  );
}

/** The stored messages minus the stored copy of the live turn, if it has been stored yet. */
function withoutLiveCopy(stored: NovaMessageDto[], live: LiveTurn): NovaMessageDto[] {
  const cut = lastUserIndex(stored);
  const question = stored[cut];
  const isLiveTurn = question !== undefined && (question.content ?? '').trim() === live.user.trim();
  return isLiveTurn ? stored.slice(0, cut) : stored;
}

function lastUserIndex(messages: NovaMessageDto[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return index;
  }
  return messages.length;
}

/**
 * A step's words with its ids taken out: "Waiting for cmvvrderz000z… to finish"
 * says nothing a person reads; "Waiting for the job to finish" does. A cuid is
 * c + 24 lowercase letters and digits.
 */
export function humanizeSummary(summary: string): string {
  return summary.replace(/\bc[a-z0-9]{20,}\b/g, 'the job');
}
