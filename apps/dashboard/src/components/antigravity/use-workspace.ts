'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AntigravityContentPart,
  AntigravityConversationDto,
  AntigravityToolCall,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { readTurn } from './stream';

export type Effort = 'low' | 'medium' | 'high';

/** Per-browser conveniences. The same keys the standalone app used. */
const ACTIVE_CHAT_KEY = 'antigravity-active-conversation';
const TOOLS_KEY = 'antigravity-function-tools';

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Private mode. The workspace still works for the session.
  }
}

export interface PendingCall {
  call: AntigravityToolCall;
}

/** What the transcript shows while a turn is arriving, before the server has it. */
export interface LiveTurn {
  /** What was just sent, painted before the server has stored it. Null for a regenerate or a tool result. */
  user: string | AntigravityContentPart[] | null;
  text: string;
  thoughts: string;
  toolCalls: AntigravityToolCall[] | null;
  status: 'streaming' | 'complete' | 'stopped' | 'error';
  error?: string;
}

/**
 * The workspace's state, in one place.
 *
 * The server is authoritative: after every turn the conversation is reloaded
 * rather than patched from what the browser thinks arrived. What lives here is
 * the in-flight turn, the draft, and the two conveniences the standalone app
 * kept in `localStorage` — the last open chat and the function declarations.
 */
export function useWorkspace() {
  const client = useQueryClient();

  const accounts = useQuery({ queryKey: ['antigravity', 'accounts'], queryFn: api.antigravity.accounts });
  const models = useQuery({ queryKey: ['antigravity', 'models'], queryFn: api.antigravity.models, staleTime: 5 * 60_000 });
  const conversations = useQuery({
    queryKey: ['antigravity', 'conversations'],
    queryFn: api.antigravity.conversations,
  });

  const [activeId, setActiveId] = useState<string | null>(null);
  const [tools, setTools] = useState<Record<string, unknown>[]>([]);
  const [live, setLive] = useState<LiveTurn | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Restored in an effect, not during render, so the server and client markup
  // agree on first paint.
  useEffect(() => {
    setActiveId(readStorage(ACTIVE_CHAT_KEY));
    const raw = readStorage(TOOLS_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) setTools(parsed as Record<string, unknown>[]);
      } catch {
        writeStorage(TOOLS_KEY, null);
      }
    }
  }, []);

  const conversation = useQuery({
    queryKey: ['antigravity', 'conversation', activeId],
    queryFn: () => api.antigravity.conversation(activeId!),
    enabled: activeId !== null,
    retry: false,
  });

  // A conversation deleted elsewhere, or a stale id from another lab, must not
  // leave the page stuck on a 404.
  useEffect(() => {
    if (conversation.isError && activeId) select(null);
  }, [conversation.isError]);

  const select = useCallback((id: string | null) => {
    setActiveId(id);
    setLive(null);
    writeStorage(ACTIVE_CHAT_KEY, id);
  }, []);

  const saveTools = useCallback((next: Record<string, unknown>[]) => {
    setTools(next);
    writeStorage(TOOLS_KEY, next.length ? JSON.stringify(next) : null);
  }, []);

  // Takes the id rather than reading `activeId`: the first message of a new
  // chat is sent from a closure built before `select` ran, and invalidating
  // the old (null) id left the new conversation showing nothing until the
  // next turn.
  const invalidate = useCallback(
    async (id: string | null = activeId) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['antigravity', 'conversations'] }),
        id ? client.invalidateQueries({ queryKey: ['antigravity', 'conversation', id] }) : Promise.resolve(),
        client.invalidateQueries({ queryKey: ['antigravity', 'readiness'] }),
      ]);
    },
    [client, activeId],
  );

  /**
   * Runs one streamed turn and paints it as it arrives.
   *
   * On any ending — finished, stopped, or failed — the server's copy is
   * reloaded and the live turn is dropped. The optimistic text is never kept,
   * because the server is the one that knows whether the turn was recorded as
   * `stopped`.
   */
  const run = useCallback(
    async (
      id: string,
      path: string,
      body: Record<string, unknown>,
      user: string | AntigravityContentPart[] | null,
    ) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setLive({ user, text: '', thoughts: '', toolCalls: null, status: 'streaming' });

      try {
        const response = await api.antigravity.stream(path, body, controller.signal);
        if (!response.ok) {
          const detail = (await response.json().catch(() => ({}))) as { message?: string };
          setLive({
            user,
            text: '',
            thoughts: '',
            toolCalls: null,
            status: 'error',
            error: detail.message ?? `The turn failed (${response.status})`,
          });
          return;
        }

        for await (const event of readTurn(response)) {
          if (controller.signal.aborted) break;
          setLive((current) => {
            const base = current ?? { user, text: '', thoughts: '', toolCalls: null, status: 'streaming' as const };
            switch (event.type) {
              case 'delta':
                return { ...base, text: base.text + event.text };
              case 'thought':
                return { ...base, thoughts: base.thoughts + event.text };
              case 'tool_calls':
                return { ...base, toolCalls: event.toolCalls };
              case 'error':
                return { ...base, status: 'error', error: event.message };
              case 'done':
                return { ...base, status: event.status };
              default:
                return base;
            }
          });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setLive((current) => ({
            ...(current ?? { user, text: '', thoughts: '', toolCalls: null }),
            status: 'error',
            error: error instanceof Error ? error.message : 'The turn failed',
          }));
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        await invalidate(id);
        // Brief hold so the final state is visible before the server copy
        // replaces it; then the transcript is the record.
        setLive(null);
      }
    },
    [invalidate],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const turnOptions = useCallback(
    (options: { webSearch: boolean; effort: Effort | null }) => ({
      webSearch: options.webSearch,
      ...(options.effort ? { reasoningEffort: options.effort } : {}),
      ...(tools.length ? { tools } : {}),
    }),
    [tools],
  );

  const send = useCallback(
    (id: string, content: string | AntigravityContentPart[], options: { webSearch: boolean; effort: Effort | null }) =>
      run(id, `${id}/messages`, { content, ...turnOptions(options) }, content),
    [run, turnOptions],
  );

  const regenerate = useCallback(
    (id: string, options: { webSearch: boolean; effort: Effort | null }) =>
      run(id, `${id}/regenerate`, turnOptions(options), null),
    [run, turnOptions],
  );

  const resend = useCallback(
    (
      id: string,
      messageId: string,
      content: string | AntigravityContentPart[],
      options: { webSearch: boolean; effort: Effort | null },
    ) => run(id, `${id}/messages/${messageId}/resend`, { content, ...turnOptions(options) }, content),
    [run, turnOptions],
  );

  const submitToolResult = useCallback(
    (id: string, call: AntigravityToolCall, result: string, options: { webSearch: boolean; effort: Effort | null }) =>
      run(id, `${id}/tools/${call.id}/result`, { name: call.function.name, result, ...turnOptions(options) }, null),
    [run, turnOptions],
  );

  const create = useMutation({
    mutationFn: (input: { credentialId: string; model: string; reasoningEffort?: Effort }) =>
      api.antigravity.createConversation(input),
    onSuccess: async (created) => {
      await client.invalidateQueries({ queryKey: ['antigravity', 'conversations'] });
      select(created.id);
    },
  });

  const rename = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      api.antigravity.patchConversation(id, { title }),
    onSuccess: () => invalidate(),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.antigravity.removeConversation(id),
    onSuccess: async (_result, id) => {
      await client.invalidateQueries({ queryKey: ['antigravity', 'conversations'] });
      if (activeId === id) select(null);
    },
  });

  /** The first function call the model made that nobody has answered yet. */
  const pendingCall = (dto: AntigravityConversationDto | undefined): AntigravityToolCall | null => {
    if (!dto) return null;
    const answered = new Set(dto.messages.map((m) => m.toolCallId).filter(Boolean));
    for (const message of dto.messages) {
      for (const call of message.toolCalls ?? []) {
        if (!answered.has(call.id)) return call;
      }
    }
    return null;
  };

  return {
    accounts,
    models,
    conversations,
    conversation,
    activeId,
    select,
    live,
    stop,
    send,
    regenerate,
    resend,
    submitToolResult,
    create,
    rename,
    remove,
    tools,
    saveTools,
    pendingCall,
    invalidate,
  };
}

export type Workspace = ReturnType<typeof useWorkspace>;
