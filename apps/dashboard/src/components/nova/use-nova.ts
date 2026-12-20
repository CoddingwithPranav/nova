'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  storedHoldsTurn,
  appendThought,
  type NovaEvent,
  type NovaTurn,
  type ThinkSpan,
  type NovaPendingField,
  type NovaSaveAnswer,
  type NovaSaveProposal,
  type ToolChoice,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { readEvents } from '@/lib/sse';
import { signalBrain } from './brain-signals';
import type { NovaState } from '@homelab/nova-visual';

/**
 * What the orb is doing, which is also what the page shows.
 *
 * `working` is the state the source hologram had no concept of and the lab
 * most needs: a tool is running, which for a workflow means the run has
 * started and the answer is still minutes away.
 */
export type { NovaState } from '@homelab/nova-visual';

/** One tool call as the transcript shows it. */
export interface LiveCall {
  callId: string;
  name: string;
  summary: string;
  status: 'running' | 'ok' | 'failed' | 'declined';
  result?: string;
  /**
   * The run or job this call started.
   *
   * Carried on the event rather than parsed out of `summary`, so the Work
   * column can follow the job's real progress and offer a Stop that works.
   */
  ref?: { jobId?: string; runId?: string };
  /**
   * When it started and stopped, so the work lane can draw duration rather
   * than a row of equal cards. Stamped here because this reducer is the only
   * place that sees both ends of a call.
   */
  startedAt: number;
  endedAt?: number;
}

/** A fork the turn is blocked on: several tools would do, pick one. */
export interface PendingChoice {
  callId: string;
  purpose: string;
  options: ToolChoice[];
}

/** Values the operator must pick before a call goes ahead. */
export interface PendingFields {
  callId: string;
  purpose: string;
  fields: NovaPendingField[];
}

/** A draft automation the operator may keep. */
export interface PendingSave {
  callId: string;
  proposal: NovaSaveProposal;
}

/** A gate the turn is blocked on, waiting for this operator. */
export interface PendingConfirm {
  callId: string;
  name: string;
  summary: string;
  cost: string;
}

export interface LiveTurn {
  user: string;
  text: string;
  thoughts: string;
  /**
   * The same thinking, cut into periods with timestamps.
   *
   * `thoughts` stays a single string because that is what reads as prose;
   * this is what the trace lane draws. Both are kept rather than one derived
   * from the other, since the deltas carry no boundaries and the periods are
   * inferred from arrival gaps (`appendThought`).
   */
  thinking: ThinkSpan[];
  calls: LiveCall[];
  /**
   * Set when a tool call starts, cleared by the next text.
   *
   * The loop's iterations each stream their own text, and the deltas carry no
   * boundary between them — so without this, text written before a call and
   * text written after it ran together into one sentence ("…with check.Checking…").
   */
  breakBeforeText?: boolean;
  /** Where the turn's time axis begins — before the first tool call. */
  startedAt: number;
  status: 'streaming' | 'complete' | 'stopped' | 'max_iterations' | 'error';
  error?: string;
  /** Nova speaking up on her own — work she started finished. There is no question. */
  followUp?: boolean;
}

/** A turn as it begins: one question asked, nothing answered yet. */
export function newLiveTurn(user: string, followUp = false): LiveTurn {
  return {
    user,
    ...(followUp ? { followUp: true } : {}),
    text: '',
    thoughts: '',
    thinking: [],
    calls: [],
    startedAt: Date.now(),
    status: 'streaming',
  };
}

/**
 * One Nova conversation, live.
 *
 * The server is authoritative: the optimistic live turn is painted as events
 * arrive and then thrown away when the conversation reloads. That is the same
 * rule the Antigravity workspace follows, and it exists because a merge of
 * optimistic text with the stored transcript is where a turn that was
 * interrupted starts looking like one that finished.
 */
export function useNova() {
  const queryClient = useQueryClient();
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [live, setLive] = useState<LiveTurn | null>(null);
  const [confirming, setConfirming] = useState<PendingConfirm | null>(null);
  const [choosing, setChoosing] = useState<PendingChoice | null>(null);
  const [asking, setAsking] = useState<PendingFields | null>(null);
  const [saving, setSaving] = useState<PendingSave | null>(null);
  const [state, setState] = useState<NovaState>('idle');
  const abortRef = useRef<AbortController | null>(null);

  /**
   * Retires a finished live turn once the stored copy has been read back.
   *
   * It was never retired, and that was the whole of "Nova only tells me it is
   * done when I ask": the transcript hides every stored message after the last
   * question while a live turn exists, and a follow-up's report is exactly
   * such a message. So the report sat in the database, hidden, until the next
   * question made it visible. Keyed on `startedAt` so a newer turn that has
   * already begun is never the one removed; an error stays, because its
   * message exists only here.
   */
  const liveRef = useRef<LiveTurn | null>(null);
  liveRef.current = live;

  const settle = useCallback(
    async (target: string, startedAt: number) => {
      void queryClient.invalidateQueries({ queryKey: ['nova', 'activity', target] });
      // Retired only once the stored copy holds it (`storedHoldsTurn`): a
      // refetch that lands a tick late, fails, or beats the server's write was
      // a reply that blinked out, or vanished until the next question. The
      // transcript already swaps to the stored copy the moment it holds the
      // turn; this only tidies the live one away afterwards.
      for (const wait of [0, 600, 1_500, 3_000]) {
        if (wait) await new Promise((resolve) => window.setTimeout(resolve, wait));
        const current = liveRef.current;
        if (!current || current.startedAt !== startedAt) return;
        const stored = await queryClient
          .fetchQuery({
            queryKey: ['nova', 'conversation', target],
            queryFn: () => api.nova.conversation(target),
            staleTime: 0,
          })
          .catch(() => null);
        if (stored && storedHoldsTurn(stored.messages, current)) {
          setLive((now) =>
            now &&
            now.startedAt === startedAt &&
            now.status !== 'streaming' &&
            now.status !== 'error'
              ? null
              : now,
          );
          return;
        }
      }
      // Never held: the live copy stays — it is the only copy of what she said.
    },
    [queryClient],
  );

  const accounts = useQuery({
    queryKey: ['nova', 'accounts'],
    queryFn: () => api.antigravity.readiness(),
  });

  const models = useQuery({
    queryKey: ['nova', 'models'],
    queryFn: () => api.antigravity.models(),
  });

  const conversations = useQuery({
    queryKey: ['nova', 'conversations'],
    queryFn: () => api.nova.conversations(),
  });

  /** The conversation's tool calls, so Activity keeps every turn, not the live one alone. */
  const activity = useQuery({
    queryKey: ['nova', 'activity', conversationId],
    queryFn: () => api.nova.activity(conversationId!),
    enabled: Boolean(conversationId),
  });

  const conversation = useQuery({
    queryKey: ['nova', 'conversation', conversationId],
    queryFn: () => api.nova.conversation(conversationId as string),
    enabled: Boolean(conversationId),
  });

  const create = useMutation({
    mutationFn: (input: { credentialId: string; model: string }) =>
      api.nova.createConversation(input),
    onSuccess: (created) => {
      setConversationId(created.id);
      void queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] });
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.nova.removeConversation(id),
    onSuccess: (_result, id) => {
      if (id === conversationId) setConversationId(null);
      void queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] });
    },
  });

  /** The conversation the live turn is running on, stale state or not. */
  const activeRef = useRef<string | null>(null);

  /** Answers a gate. The turn is blocked until this lands. */
  const answer = useCallback(
    async (approved: boolean) => {
      const pending = confirming;
      const target = activeRef.current ?? conversationId;
      if (!pending || !target) return;
      setConfirming(null);
      setState('thinking');
      await api.nova.confirm(target, pending.callId, approved).catch(() => undefined);
    },
    [confirming, conversationId],
  );

  /** Takes one option off a choose-a-tool card. Null means none of them. */
  const choose = useCallback(
    async (toolId: string | null) => {
      const pending = choosing;
      const target = activeRef.current ?? conversationId;
      if (!pending || !target) return;
      setChoosing(null);
      setState('thinking');
      await api.nova.choose(target, pending.callId, toolId).catch(() => undefined);
    },
    [choosing, conversationId],
  );

  /** The picks off a fields card, keyed by field key. Null is Cancel. */
  const answerFields = useCallback(
    async (values: Record<string, string> | null) => {
      const pending = asking;
      const target = activeRef.current ?? conversationId;
      if (!pending || !target) return;
      setAsking(null);
      setState('thinking');
      await api.nova.answerFields(target, pending.callId, values).catch(() => undefined);
    },
    [asking, conversationId],
  );

  /** The save card's answer: keep under a name (and schedule), or null to discard. */
  const answerSave = useCallback(
    async (save: NovaSaveAnswer | null) => {
      const pending = saving;
      const target = activeRef.current ?? conversationId;
      if (!pending || !target) return;
      setSaving(null);
      setState('thinking');
      await api.nova.answerSave(target, pending.callId, save).catch(() => undefined);
    },
    [saving, conversationId],
  );

  const stop = useCallback(() => {
    // The server first: aborting the stream alone only lands when the turn
    // next emits, and a turn blocked in a tool call emits nothing for minutes.
    const target = activeRef.current;
    if (abortRef.current && target) void api.nova.stop(target).catch(() => undefined);
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  /**
   * Sends a turn.
   *
   * `to` is explicit because the first message of a new conversation is sent
   * in the same tick the conversation is created, and React has not applied
   * `setConversationId` yet — reading it off state here silently dropped every
   * opening message, which looked exactly like "text does not work".
   */
  const send = useCallback(
    async (turn: NovaTurn, to?: string) => {
      const target = to ?? conversationId;
      if (!target) return;

      stop();
      const controller = new AbortController();
      abortRef.current = controller;

      activeRef.current = target;
      const mine = newLiveTurn(turn.content);
      setLive(mine);
      setState('thinking');

      try {
        const response = await api.nova.stream(target, turn, controller.signal);
        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          throw new Error(detail.slice(0, 300) || `The turn failed (${response.status})`);
        }

        for await (const event of readEvents<NovaEvent>(response)) {
          applyEvent(event, {
            setLive,
            setConfirming,
            setChoosing,
            setAsking,
            setSaving,
            setState,
          });
        }
      } catch (error) {
        if (controller.signal.aborted) {
          setLive((current) => (current ? { ...current, status: 'stopped' } : current));
        } else {
          const message = error instanceof Error ? error.message : 'The turn failed';
          setLive((current) =>
            current ? { ...current, status: 'error', error: message } : current,
          );
        }
      } finally {
        abortRef.current = null;
        setConfirming(null);
        setChoosing(null);
        setAsking(null);
        setSaving(null);
        setState('idle');
        // The server settled the transcript in its own `finally`; reload it and
        // drop the optimistic copy rather than trying to reconcile the two.
        await settle(target, mine.startedAt);
        await queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] });
        // The server names a new conversation after its first answer, a few
        // seconds behind it; read the list again once that has had time.
        window.setTimeout(() => {
          void queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] });
        }, 6_000);
      }
    },
    [conversationId, queryClient, stop, settle],
  );

  /**
   * Nova speaking up on her own.
   *
   * One stream per open conversation, held for as long as it is open and
   * reopened when a proxy or a deploy drops it. A follow-up arrives as the
   * same events a typed turn does and is painted as a live turn with no
   * question above it, then settled like any other. It never runs over a turn
   * the operator is in: the server makes each wait for the other.
   */
  useEffect(() => {
    if (!conversationId) return;
    const controller = new AbortController();
    const setters = { setLive, setConfirming, setChoosing, setAsking, setSaving, setState };

    void (async () => {
      let delay = 2_000;
      while (!controller.signal.aborted) {
        let startedAt: number | null = null;
        try {
          const response = await api.nova.events(conversationId, controller.signal);
          if (!response.ok) throw new Error(String(response.status));
          delay = 2_000;
          for await (const event of readEvents<NovaEvent | { type: 'ping' }>(response)) {
            if (event.type === 'ping') continue;
            if (startedAt === null) {
              // A burst that only saves or ends has nothing to paint — opening
              // an empty follow-up for it flashed "Thinking" and vanished. The
              // save still closes its card.
              if (event.type === 'saved') {
                setSaving(null);
                continue;
              }
              if (event.type === 'done') continue;
              const turn = newLiveTurn('', true);
              startedAt = turn.startedAt;
              setLive(turn);
              setState('thinking');
            }
            applyEvent(event, setters);
            if (event.type === 'done') {
              const settled = startedAt;
              startedAt = null;
              setState('idle');
              void settle(conversationId, settled);
            }
          }
        } catch {
          // Dropped, refused or aborted — the loop decides which.
        }
        if (controller.signal.aborted) return;
        await new Promise((resolve) => window.setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 30_000);
      }
    })();

    return () => controller.abort();
  }, [conversationId, settle]);

  return {
    accounts,
    models,
    conversations,
    conversation,
    activity,
    conversationId,
    setConversationId,
    create,
    remove,
    live,
    setLive,
    confirming,
    setConfirming,
    answer,
    choosing,
    setChoosing,
    choose,
    asking,
    setAsking,
    answerFields,
    saving,
    setSaving,
    answerSave,
    state,
    setState,
    send,
    settle,
    stop,
    streaming: Boolean(abortRef.current),
  };
}

export interface Setters {
  setLive: (update: (current: LiveTurn | null) => LiveTurn | null) => void;
  setConfirming: (value: PendingConfirm | null) => void;
  setChoosing: (value: PendingChoice | null) => void;
  setAsking: (value: PendingFields | null) => void;
  setSaving?: (value: PendingSave | null) => void;
  setState: (value: NovaState) => void;
}

export function applyEvent(
  event: NovaEvent,
  { setLive, setConfirming, setChoosing, setAsking, setSaving, setState }: Setters,
): void {
  switch (event.type) {
    case 'delta':
      setState('speaking');
      setLive((current) =>
        current
          ? {
              ...current,
              text:
                current.text +
                (current.breakBeforeText && current.text.trim().length > 0 ? '\n\n' : '') +
                event.text,
              breakBeforeText: false,
            }
          : current,
      );
      break;

    case 'thought':
      setLive((current) =>
        current
          ? {
              ...current,
              thoughts: current.thoughts + event.text,
              thinking: appendThought(current.thinking, event.text, Date.now()),
            }
          : current,
      );
      break;

    case 'tool_start':
      setState('working');
      setLive((current) =>
        current
          ? {
              ...current,
              breakBeforeText: true,
              calls: [
                ...current.calls,
                {
                  callId: event.callId,
                  name: event.name,
                  summary: event.summary,
                  status: 'running',
                  startedAt: Date.now(),
                },
              ],
            }
          : current,
      );
      break;

    case 'tool_end':
      setState('thinking');
      // A memory written or forgotten grows or prunes a neuron.
      if (event.ok && (event.name === 'remember' || event.name === 'forget'))
        signalBrain({ type: 'changed' });
      setLive((current) =>
        current
          ? {
              ...current,
              calls: current.calls.map((call) =>
                call.callId === event.callId
                  ? {
                      ...call,
                      status: event.ok ? 'ok' : 'failed',
                      result: event.summary,
                      endedAt: Date.now(),
                      ...(event.ref ? { ref: event.ref } : {}),
                    }
                  : call,
              ),
            }
          : current,
      );
      break;

    case 'confirm':
      // The turn is now blocked on a person. Nothing else will arrive until
      // the answer is posted.
      setState('idle');
      setConfirming({
        callId: event.callId,
        name: event.name,
        summary: event.summary,
        cost: event.cost,
      });
      break;

    case 'choose':
      // Blocked on a person, exactly as `confirm` is. Nothing else arrives
      // until an option is taken or the gate times out.
      setState('idle');
      setChoosing({ callId: event.callId, purpose: event.purpose, options: event.options });
      break;

    case 'chosen':
      // The server settled it — possibly on a timeout, or from another tab.
      setChoosing(null);
      break;

    case 'fields':
      // Blocked on a person, like `choose`: a selection, not a question.
      setState('idle');
      setAsking({ callId: event.callId, purpose: event.purpose, fields: event.fields });
      break;

    case 'fields_answered':
      setAsking(null);
      break;

    case 'save':
      setState('idle');
      setSaving?.({ callId: event.callId, proposal: event.proposal });
      break;

    case 'saved':
      setSaving?.(null);
      break;

    case 'declined':
      setLive((current) =>
        current
          ? {
              ...current,
              calls: current.calls.map((call) =>
                call.callId === event.callId
                  ? { ...call, status: 'declined', endedAt: Date.now() }
                  : call,
              ),
            }
          : current,
      );
      break;

    case 'recalled':
      signalBrain({ type: 'fire', ids: event.ids });
      break;

    case 'error':
      setLive((current) =>
        current ? { ...current, status: 'error', error: event.message } : current,
      );
      break;

    case 'done':
      setLive((current) => (current ? { ...current, status: event.status } : current));
      break;

    default:
      break;
  }
}
