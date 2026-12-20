'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useNova } from './use-nova';
import { devicePosition } from './device-position';

/**
 * Nova, above the page.
 *
 * She used to be a route, which made her something you navigate *away* from —
 * the opposite of an assistant. Lifting the state here means the conversation,
 * and a turn in flight survive closing the surface, and the mark in the top bar
 * can show what she is doing from any page in the lab.
 *
 * Text only. Nova speaks and hears on the phone alone (ADR 0040); the web is
 * where she is typed to.
 */

type Nova = ReturnType<typeof useNova>;

interface NovaContextValue extends Nova {
  /** Whether the full-screen surface is showing. */
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;

  notice: string | null;
  setNotice: (notice: string | null) => void;

  /** The one way to send. */
  ask: (content: string) => Promise<void>;

  /**
   * The conversation to talk on, creating one if there is none.
   *
   * Returns null when no account is ready, having set `notice` to say so —
   * the `+` button used to make that decision inline and do nothing at all
   * when it came out empty.
   */
  ensureConversation: () => Promise<string | null>;

  /**
   * The account and model a *new* conversation starts on, when the operator
   * picked one before sending anything. Remembered per browser; null fields
   * fall back to the recommended account and the first agentic model.
   */
  preferred: SessionPair;
  setPreferred: (pair: SessionPair) => void;
  /** Starts a fresh conversation on this pair and switches to it. */
  startOn: (pair: { credentialId: string; model: string }) => Promise<string | null>;
}

export interface SessionPair {
  credentialId: string | null;
  model: string | null;
}

const NovaContext = createContext<NovaContextValue | null>(null);

const SESSION_KEY = 'homelab.nova.session';

export function NovaProvider({ children }: { children: ReactNode }) {
  const nova = useNova();
  const [open, setOpenState] = useState(false);
  const router = useRouter();
  const pathname = usePathname();
  // Nova works on the Overview (her workspace replaced the full-screen
  // takeover), so opening her from any other page goes there.
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenState(next);
      if (next && pathname !== '/') router.push('/');
    },
    [pathname, router],
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [preferred, setPreferredState] = useState<SessionPair>({ credentialId: null, model: null });
  const { conversationId } = nova;

  // The operator's account and model pick, remembered per browser.
  useEffect(() => {
    try {
      const stored = JSON.parse(
        window.localStorage.getItem(SESSION_KEY) ?? 'null',
      ) as SessionPair | null;
      if (stored)
        setPreferredState({
          credentialId: stored.credentialId ?? null,
          model: stored.model ?? null,
        });
    } catch {
      // Blocked or mangled storage: the recommended pair is the default anyway.
    }
  }, []);

  const setPreferred = useCallback((pair: SessionPair) => {
    setPreferredState(pair);
    try {
      window.localStorage.setItem(SESSION_KEY, JSON.stringify(pair));
    } catch {
      // Remembered for this page only.
    }
  }, []);

  /**
   * The conversation to talk on.
   *
   * Typing into an empty surface used to send nothing: `send` returns silently
   * without a conversation and only the `+` button ever created one, so the
   * draft was cleared and the message vanished. The Antigravity workspace has
   * always done this — `ensureConversation` there — and Nova's `send` already
   * takes an explicit `to` for exactly this case, because the id does not
   * reach state until after the tick that creates it.
   */
  const ensureConversation = useCallback(async (): Promise<string | null> => {
    if (conversationId) return conversationId;

    const accounts = nova.accounts.data?.data ?? [];
    const recommended = nova.accounts.data?.recommendedAccountId;
    // The operator's own pick first, if it is still connected and ready.
    const account =
      accounts.find((entry) => entry.id === preferred.credentialId && entry.ready) ??
      accounts.find((entry) => entry.id === recommended) ??
      accounts.find((entry) => entry.ready);

    // Only a model that can call a tool and answer in text. The registry's
    // first key is an *image* model, which answers a question about the lab
    // with prose and a picture and never calls anything.
    const models = nova.models.data?.data ?? [];
    const model =
      models.find((entry) => entry.id === preferred.model && entry.agentic) ??
      models.find((entry) => entry.agentic) ??
      models[0];

    if (!account) {
      setNotice(
        accounts.length === 0
          ? 'No Antigravity account is connected. Add one on the Antigravity page.'
          : 'No Antigravity account is ready. Check the Antigravity page.',
      );
      return null;
    }
    if (!model) {
      setNotice('Antigravity published no models to talk on.');
      return null;
    }

    try {
      const created = await nova.create.mutateAsync({ credentialId: account.id, model: model.id });
      setNotice(null);
      return created.id;
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : 'Could not start a conversation.');
      return null;
    }
  }, [conversationId, nova.accounts.data, nova.models.data, nova.create, preferred]);

  const startOn = useCallback(
    async (pair: { credentialId: string; model: string }): Promise<string | null> => {
      try {
        const created = await nova.create.mutateAsync(pair);
        setNotice(null);
        return created.id;
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : 'Could not start a conversation.');
        return null;
      }
    },
    [nova.create],
  );

  /** One way in: a typed turn, over SSE. */
  const ask = useCallback(
    async (content: string) => {
      const text = content.trim();
      if (!text) return;
      // The id is passed explicitly: a conversation created in this tick has
      // not reached `conversationId` yet, and reading it off state here is
      // what silently dropped every opening message.
      const target = await ensureConversation();
      if (!target) return;
      const position = await devicePosition();
      await nova.send({ content: text, ...(position ? { position } : {}) }, target);
    },
    [nova, ensureConversation],
  );

  const value = useMemo<NovaContextValue>(
    () => ({
      ...nova,
      open,
      setOpen,
      toggle: () => setOpen(!open),
      notice,
      setNotice,
      ask,
      ensureConversation,
      preferred,
      setPreferred,
      startOn,
    }),
    [nova, open, notice, ask, ensureConversation, preferred, setPreferred, startOn],
  );

  return <NovaContext.Provider value={value}>{children}</NovaContext.Provider>;
}

export function useNovaContext(): NovaContextValue {
  const value = useContext(NovaContext);
  if (!value) throw new Error('useNovaContext must be used inside NovaProvider');
  return value;
}
