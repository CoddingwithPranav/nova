'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { ArrowUp, Brain, ChevronDown, MessagesSquare, Orbit, Plus, Search, SlidersHorizontal, Square, Trash2, X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import type { JobDto } from '@homelab/shared';
import { Orb } from './orb';
import { Brain as MemoryBrain } from './brain';
import { Transcript } from './transcript';
import { ConfirmCard } from './confirm-card';
import { ChooseCard } from './choose-card';
import { FieldsCard } from './fields-card';
import { SaveCard } from './save-card';
import { SessionPicker } from './session-picker';
import { McpButton, McpPanel } from '@/components/mcp/mcp-panel';
import { Modal } from '@/components/ui/modal';
import { AutoApproveSwitch } from './auto-approve';
import { LocationSwitch } from './location-switch';
import { ResultsShelf } from './results-shelf';
import { StepsList, stepFromActivity, stepFromLive } from './steps-list';
import { ResultLightbox } from './result-lightbox';
import { startedRefs, useJobs } from './use-turn-jobs';
import { MemoryPanel } from './memory-panel';
import { GestureNote } from './gesture-note';
import { useMediaQuery } from '@/lib/use-media-query';
import { NOVA_TOPBAR_SLOT } from '../sidebar';
import { useNovaContext } from './nova-provider';
import { api } from '@/lib/api';
import { formatRelativeTime } from '@/lib/format';
import type { NovaState } from './use-nova';
import { useGestures } from '../gestures/gesture-provider';
import { WebVoiceProvider } from '../voice/web-voice-provider';
import { TalkButton, VoiceLine, VoiceSettings, VoiceStatus } from '../voice/voice-settings';

/**
 * The Overview, which is where Nova lives (operator, 2026-10-30: one page,
 * not a takeover and not a second screen). Before anything is said it is the
 * phone's home — the orb, the greeting, the Ask pill. Once a conversation has
 * words in it the orb shrinks to a band, the transcript takes the middle and
 * the pill becomes its composer; Activity (what she made, and the steps that
 * made it) joins on the right once there is something in it, or as a sheet on
 * a phone. New conversation brings the hero back. Nothing switches screens.
 */
const BRAIN_KEY = 'homelab.nova.brain';

/** How long a result you picked stays put when a newer one arrives. */
const PICK_HOLD_MS = 30_000;

export function NovaHome(props: { hero: React.ReactNode; footer: React.ReactNode }) {
  // The browser's voice lives with the pill it talks through.
  return (
    <WebVoiceProvider>
      <NovaHomeSurface {...props} />
    </WebVoiceProvider>
  );
}

function NovaHomeSurface({ hero, footer }: { hero: React.ReactNode; footer: React.ReactNode }) {
  const nova = useNovaContext();
  const gestures = useGestures();
  const [draft, setDraft] = useState('');

  const [mounted, setMounted] = useState(false);
  const [brainView, setBrainView] = useRemembered(BRAIN_KEY, true);
  const wide = useMediaQuery('(min-width: 1024px)');
  const [sheet, setSheet] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  /** The job whose files the lightbox is showing, if any. */
  const [showing, setShowing] = useState<JobDto | undefined>(undefined);

  // Declared above the early return below: these are hooks, so what they read
  // has to be in hand before anything can bail out.
  const calls = nova.live?.calls ?? [];
  const messages = nova.conversation.data?.messages;
  const refs = useMemo(() => startedRefs(messages ?? [], calls), [messages, calls]);
  const jobIds = useMemo(() => refs.flatMap((ref) => (ref.jobId ? [ref.jobId] : [])), [refs]);
  const queryClient = useQueryClient();
  const conversationId = nova.conversationId;
  const hasLive = Boolean(nova.live && nova.live.status === 'streaming');
  // A job finishing after the turn ended is when the server writes Nova's
  // follow-up. It arrives on the conversation's events stream now; this
  // re-read is the fallback for a stream that was down at that moment.
  const onSettled = useCallback(() => {
    if (!conversationId || hasLive) return;
    for (const delay of [3_000, 8_000, 15_000, 30_000, 60_000]) {
      window.setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['nova', 'conversation', conversationId] });
        void queryClient.invalidateQueries({ queryKey: ['nova', 'activity', conversationId] });
      }, delay);
    }
  }, [conversationId, hasLive, queryClient]);
  const jobs = useJobs(jobIds, onSettled);

  // One result shows at a time. The newest is chosen for you whenever a new
  // one arrives — unless you picked something in the last half-minute, since
  // yanking the picture you are looking at away is worse than not following.
  const [picked, setPicked] = useState<{ key: string; at: number } | null>(null);
  const newest = refs[0]?.key ?? null;
  const [followed, setFollowed] = useState<string | null>(newest);
  useEffect(() => {
    if (newest === followed) return;
    setFollowed(newest);
    setPicked((current) => (current && Date.now() - current.at < PICK_HOLD_MS ? current : null));
  }, [newest, followed]);
  const selected = picked && refs.some((ref) => ref.key === picked.key) ? picked.key : newest;
  const select = useCallback((key: string) => setPicked({ key, at: Date.now() }), []);

  // Every step in the conversation: the stored history, then the live turn.
  // The turn count is taken when a live turn begins, before the conversation
  // has been re-read with it — so stored steps from that turn on are the live
  // turn's own, already shown live, and are left out rather than doubled.
  const storedTurns = (messages ?? []).filter((message) => message.role === 'user').length;
  const liveStartedAt = nova.live?.startedAt ?? null;
  // Keyed on the live turn alone, deliberately: the count is the one in force
  // when the turn began, and must not move when the conversation is re-read.
  const liveTurn = useMemo(() => (liveStartedAt === null ? null : storedTurns), [liveStartedAt]);
  const activity = nova.activity.data;
  const steps = useMemo(
    () => [
      ...(activity ?? [])
        .filter((entry) => liveTurn === null || entry.turn < liveTurn)
        .map(stepFromActivity),
      ...(liveTurn === null ? [] : calls.map((call) => stepFromLive(call, liveTurn))),
    ],
    [activity, calls, liveTurn],
  );

  useEffect(() => setMounted(true), []);
  // The top bar's slot for the conversation chip, found once it is drawn.
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => setSlot(document.getElementById(NOVA_TOPBAR_SLOT)), []);

  // Opening Nova from another page lands here with the composer focused.
  useEffect(() => {
    if (nova.open) composer.current?.focus();
  }, [nova.open]);

  if (!mounted) return null;

  const state = nova.state;
  const conversations = nova.conversations.data?.data ?? [];
  const current = conversations.find((entry) => entry.id === nova.conversationId);

  const running = calls.filter((call) => call.status === 'running').length;
  const chatting = (messages?.length ?? 0) > 0 || Boolean(nova.live);
  const hasActivity = refs.length > 0 || steps.length > 0;

  /* What she made above, the steps that made it below — each scrolls on its
     own, and a step that made something selects it into the viewer. */
  const lane = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-[1.2]">
        <ResultsShelf refs={refs} selected={selected} jobs={jobs} onOpen={(job) => setShowing(job)} />
      </div>
      <div className="min-h-0 flex-1 border-t border-line-bright/25">
        <StepsList steps={steps} thinking={nova.live?.thinking ?? []} liveTurn={liveTurn} selected={selected} onSelect={select} />
      </div>
    </div>
  );

  const gate = nova.saving ? (
    <SaveCard
      key={nova.saving.callId}
      proposal={nova.saving.proposal}
      onAnswer={(save) => void nova.answerSave(save)}
    />
  ) : nova.asking ? (
    <FieldsCard
      key={nova.asking.callId}
      purpose={nova.asking.purpose}
      fields={nova.asking.fields}
      onAnswer={(values) => void nova.answerFields(values)}
    />
  ) : nova.choosing ? (
    <ChooseCard
      purpose={nova.choosing.purpose}
      options={nova.choosing.options}
      onChoose={(toolId) => void nova.choose(toolId)}
    />
  ) : nova.confirming ? (
    <ConfirmCard pending={nova.confirming} onAnswer={(ok) => void nova.answer(ok)} />
  ) : null;

  const submit = async () => {
    const text = draft.trim();
    if (!text) {
      composer.current?.focus();
      return;
    }
    setDraft('');
    await nova.ask(text);
  };

  const activityTitle = (
    <span className="flex items-baseline gap-2">
      <span className="font-display text-[15px] font-semibold text-text">Activity</span>
      <span className="text-xs text-text-faint">
        {running > 0 ? `${running} running` : refs.length > 0 ? `${refs.length} result${refs.length === 1 ? '' : 's'}` : `${steps.length} step${steps.length === 1 ? '' : 's'}`}
      </span>
    </span>
  );

  /* The conversation chip and New, drawn into the top bar beside the
     Machine button; the history card drops down under it. */
  const chipNode = (
    <>
        {/* Which conversation this is — its own pill, opening the history —
          and New beside it. */}
      <button
        type="button"
        onClick={() => setMenuOpen((open) => !open)}
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        className={clsx(
          'glass flex h-10 min-w-0 max-w-[min(22rem,100%)] items-center gap-2.5 rounded-full pr-3 pl-1.5 text-left transition-colors hover:border-signal/50',
          menuOpen && 'border-signal/60',
        )}
      >
        <span className="relative grid size-7 shrink-0 place-items-center rounded-full bg-signal/14 text-signal">
          <MessagesSquare size={14} strokeWidth={1.9} aria-hidden />
          {state !== 'idle' ? <span className="pulse absolute -top-0.5 -right-0.5 size-2 rounded-full bg-signal ring-2 ring-ink" aria-hidden /> : null}
        </span>
        <span className="min-w-0 truncate text-[13px] font-semibold text-text">{titleOf(nova, conversations)}</span>
        {current && current.messageCount > 0 ? (
          <span className="tabular shrink-0 text-xs text-text-faint">{current.messageCount}</span>
        ) : null}
        <ChevronDown size={15} className={clsx('shrink-0 text-text-faint transition-transform duration-150', menuOpen && 'rotate-180')} aria-hidden />
      </button>
      <button
        type="button"
        onClick={() => {
          setMenuOpen(false);
          nova.setConversationId(null);
          composer.current?.focus();
        }}
        title="New conversation"
        className="glass flex h-10 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold text-text transition-colors hover:border-signal/50"
      >
        <Plus size={16} strokeWidth={2.25} aria-hidden />
        <span className="max-sm:sr-only">New</span>
      </button>
        {menuOpen ? (
        <>
          <button type="button" aria-label="Close the menu" className="fixed inset-0 z-40 cursor-default" onClick={() => setMenuOpen(false)} />
          <ConversationMenu onPick={() => setMenuOpen(false)} />
        </>
      ) : null}
    </>
  );

  /* The session — the centre's view, the account and model, MCP, location and
     whether she asks first — in a card that rises from the gear inside the
     pill, so neither the hero nor the conversation carries a row of switches. */
  const sessionCard = settingsOpen ? (
    <>
      <button type="button" aria-label="Close the settings" className="fixed inset-0 z-40 cursor-default" onClick={() => setSettingsOpen(false)} />
      <div
        role="dialog"
        aria-label="Session"
        className="absolute bottom-full left-0 z-50 mb-3 w-[min(21rem,calc(100vw-1.5rem))] origin-bottom-left rounded-[24px] border border-line-bright/60 bg-ink p-2 shadow-[0_18px_48px_-12px_rgb(0_0_0/0.55)] transition-[opacity,transform] duration-150 ease-out starting:scale-95 starting:opacity-0"
      >
        <div className="flex items-baseline justify-between px-2.5 pt-2 pb-2">
          <span className="font-display text-[17px] font-semibold text-text">Session</span>
          <span className="text-[11px] text-text-faint">This conversation</span>
        </div>
        <div className="space-y-0.5">
          <SettingLine label="Show">
            <div role="radiogroup" aria-label="What the centre shows" className="flex items-center gap-0.5 rounded-full border border-line-bright/40 bg-panel/60 p-0.5">
              {(
                [
                  ['orb', 'Orb', Orbit],
                  ['brain', 'Brain', Brain],
                ] as const
              ).map(([id, label, Icon]) => {
                const on = (id === 'brain') === brainView;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => setBrainView(id === 'brain')}
                    className={clsx(
                      'flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-semibold transition-colors',
                      on ? 'bg-panel-raised text-text shadow-[0_1px_3px_rgb(0_0_0/0.25)]' : 'text-text-dim hover:text-text',
                    )}
                  >
                    <Icon size={13} strokeWidth={1.9} aria-hidden />
                    {label}
                  </button>
                );
              })}
            </div>
          </SettingLine>
          <SettingLine label="Model">
            <SessionPicker compact drop="up" />
          </SettingLine>
          <SettingLine label="Tools">
            <McpButton onOpen={() => setMcpOpen(true)} />
          </SettingLine>
          <SettingLine label="Where">
            <LocationSwitch />
          </SettingLine>
          <SettingLine label="Spending">
            <AutoApproveSwitch />
          </SettingLine>
          <SettingLine label="Voice">
            <VoiceLine
              onOpen={() => {
                setSettingsOpen(false);
                setVoiceOpen(true);
              }}
            />
          </SettingLine>
        </div>
      </div>
    </>
  ) : null;

  /* The orb, or the brain: the hero's centre before anything is said; once a
     conversation runs, a full-height column on the left of a wide screen (the
     conversation keeps all the height), or a band above it on a phone. The
     orb draws no ground on the web (`transparent`), so it is light over the
     page and the page's own gradient runs straight through it. */
  const side = chatting && wide;
  const orbView = (
    <section
      aria-label={brainView ? 'Memory' : 'Nova'}
      className={clsx(
        'home-orb relative shrink-0 transition-[height,min-height] duration-500 ease-out',
        side ? 'w-[min(22rem,26%)] self-stretch' : chatting ? 'h-28 sm:h-32' : 'min-h-[220px] flex-1',
      )}
    >
      {/* The band fades out at the top and the bottom, so the orb's light
          dissolves into the page instead of stopping at an edge. */}
      <div
        className={clsx(
          'absolute inset-0',
          side
            ? '[mask-image:radial-gradient(ellipse_50%_46%_at_50%_50%,#000_58%,transparent_100%)]'
            : '[mask-image:linear-gradient(to_bottom,transparent,#000_22%,#000_78%,transparent)]',
          )}
      >
        {brainView ? <LiveBrain state={state} zoom={gestures.zoom} /> : <Orb bare state={state} level={0} zoom={gestures.zoom} />}
      </div>
    </section>
  );

  return (
    <div data-ambient="home" className="relative flex h-full min-h-0 flex-col">
      {slot ? createPortal(chipNode, slot) : null}
      {/* Which conversation, and the session's switches — one quiet row. */}
      <header className={clsx('relative z-20 flex flex-wrap items-center gap-2 px-3 sm:px-5', chatting && 'pt-2')}>
        {chatting && hasActivity && !wide ? (
          <button type="button" onClick={() => setSheet(true)} className="glass flex h-10 items-center gap-2 rounded-full px-4 text-[13px] font-semibold text-text">
            {running > 0 ? <span className="pulse size-1.5 rounded-full bg-signal" aria-hidden /> : null}
            Activity
            <span className="tabular text-xs text-signal">{running || refs.length || steps.length}</span>
          </button>
        ) : null}

      </header>

      <Modal open={mcpOpen} onClose={() => setMcpOpen(false)} title="MCP servers" size="lg">
        <McpPanel />
      </Modal>
      <Modal open={voiceOpen} onClose={() => setVoiceOpen(false)} title="Voice" subtitle="Speaks and hears in this browser" size="md">
        <VoiceSettings />
      </Modal>

      <div className="relative z-10 flex min-h-0 flex-1 gap-3 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
        {side ? orbView : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {side ? null : orbView}

          {chatting ? (
            <Transcript conversation={nova.conversation.data} live={nova.live} gate={gate} />
          ) : (
            hero
          )}

          {nova.notice ? <p className="mx-auto mt-2 w-full max-w-2xl text-center text-[13px] text-state-failed">{nova.notice}</p> : null}

          {/* The Ask pill, which is the composer: the same gradient and glow. */}
          <div className="relative mx-auto mt-6 w-full max-w-2xl shrink-0">
            {sessionCard}
            <div className="home-pill flex items-end gap-2 rounded-[30px] p-2">
              <button
                type="button"
                onClick={() => setSettingsOpen((open) => !open)}
                aria-expanded={settingsOpen}
                title="Session — view, model, tools, location, spending, voice"
                className={clsx(
                  'grid size-11 shrink-0 place-items-center rounded-full transition-colors',
                  settingsOpen ? 'bg-panel-raised text-text' : 'text-text-dim hover:bg-panel-raised/70 hover:text-text',
                )}
              >
                <SlidersHorizontal size={18} strokeWidth={1.75} aria-hidden />
                <span className="sr-only">Session settings</span>
              </button>
              <textarea
                ref={composer}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void submit();
                  }
                }}
                rows={1}
                aria-label="Ask Nova"
                placeholder={chatting ? 'Reply, ask for more, or tell her to stop' : 'Ask Nova anything…'}
                className="max-h-40 min-h-[2.75rem] flex-1 resize-none bg-transparent py-2.5 text-[15px] text-text placeholder:text-text-dim focus:outline-none"
              />
              <TalkButton />
              {nova.state === 'idle' ? (
                <button
                  type="button"
                  onClick={() => void submit()}
                  title="Send (Enter)"
                  className="grid size-11 shrink-0 place-items-center rounded-full bg-signal text-ink shadow-[0_4px_14px_-4px_color-mix(in_oklab,var(--color-signal)_70%,transparent)] transition-transform hover:scale-105 active:scale-95"
                >
                  <ArrowUp size={18} strokeWidth={2.25} aria-hidden />
                  <span className="sr-only">Send</span>
                </button>
              ) : (
                <button type="button" onClick={() => nova.stop()} title="Stop" className="glass grid size-11 shrink-0 place-items-center rounded-full text-text transition-colors hover:text-state-failed">
                  <Square size={15} aria-hidden />
                  <span className="sr-only">Stop</span>
                </button>
              )}
            </div>
            <VoiceStatus />
          </div>

          {chatting ? null : footer}
        </div>

        {chatting && hasActivity && wide ? (
          <aside aria-label="Activity" className="panel panel-in flex w-[min(26rem,34%)] shrink-0 flex-col overflow-hidden">
            <div className="flex h-12 shrink-0 items-center border-b border-line-bright/25 px-4">{activityTitle}</div>
            <div className="min-h-0 flex-1">{lane}</div>
          </aside>
        ) : null}
      </div>

      <div className="home-glow pointer-events-none absolute inset-0" aria-hidden />

      {/* A phone's Activity: a sheet from the bottom, over the conversation. */}
      {sheet && !wide ? (
        <>
          <button type="button" aria-label="Close activity" className="fixed inset-0 z-40 bg-ink/70" onClick={() => setSheet(false)} />
          <section
            role="dialog"
            aria-label="Activity"
            className="fixed inset-x-0 bottom-0 z-50 flex h-[72dvh] flex-col rounded-t-[24px] border-t border-line-bright/50 bg-panel pb-[env(safe-area-inset-bottom)] shadow-[0_-12px_40px_-12px_rgb(0_0_0/0.6)]"
          >
            <div className="flex shrink-0 items-center justify-between px-4 pt-3 pb-2">
              {activityTitle}
              <button type="button" onClick={() => setSheet(false)} className="glass grid size-10 place-items-center rounded-full text-text-dim hover:text-text">
                <X className="size-4" aria-hidden />
                <span className="sr-only">Close</span>
              </button>
            </div>
            <div className="min-h-0 flex-1">{lane}</div>
          </section>
        </>
      ) : null}

      {showing ? <ResultLightbox job={showing} onClose={() => setShowing(undefined)} /> : null}
    </div>
  );
}

/** One line of the session card: what it is, and its control. */
function SettingLine({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-2xl px-2.5 py-1.5">
      <span className="text-[13px] text-text-dim">{label}</span>
      {children}
    </div>
  );
}

/**
 * A boolean kept per browser.
 *
 * `localStorage` rather than a lab setting, the same choice the theme and the
 * microphone make: whether this screen is wide enough for both columns is a
 * property of this machine, and the worker has no screen.
 */
function useRemembered(key: string, fallback: boolean): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(fallback);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(key);
      if (stored) setValue(stored === 'on');
    } catch {
      // Site data blocked. The default stands.
    }
  }, [key]);

  return [
    value,
    (next: boolean) => {
      setValue(next);
      try {
        window.localStorage.setItem(key, next ? 'on' : 'off');
      } catch {
        // Not a reason to refuse the toggle.
      }
    },
  ];
}

/**
 * The conversations and the memory behind them, one card — the apps menu's
 * kind: start a new one, find an old one, see what she remembers, and the
 * camera's switch and the history's clear at the foot.
 */
function ConversationMenu({ onPick }: { onPick: () => void }) {
  const nova = useNovaContext();
  const conversations = nova.conversations.data?.data ?? [];
  const [query, setQuery] = useState('');
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = words.length ? conversations.filter((entry) => words.every((word) => (entry.title || 'untitled').toLowerCase().includes(word))) : conversations;

  return (
    <div
      role="menu"
      className="absolute top-12 left-0 z-50 flex max-h-[min(36rem,72dvh)] w-[min(24rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-[24px] border border-line-bright/60 bg-ink shadow-[0_18px_48px_-12px_rgb(0_0_0/0.55)] transition-[opacity,transform] duration-150 ease-out starting:scale-95 starting:opacity-0 origin-top-left"
    >
      <div className="flex items-baseline justify-between gap-3 px-4 pt-4 pb-2">
        <span className="font-display text-[17px] font-semibold text-text">Conversations</span>
        <span className="tabular text-xs text-text-faint">{conversations.length}</span>
      </div>

      <div className="space-y-2 px-2 pb-2">
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            nova.setConversationId(null);
            onPick();
          }}
          className="flex w-full items-center gap-3 rounded-2xl px-2.5 py-2 text-left transition-colors hover:bg-panel-raised/70"
        >
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-signal text-ink">
            <Plus size={16} strokeWidth={2.25} aria-hidden />
          </span>
          <span className="text-[13px] font-semibold text-text">Start a new conversation</span>
        </button>
        {conversations.length > 5 ? (
          <label className="glass flex h-9 items-center gap-2 rounded-xl px-3.5 focus-within:border-signal">
            <Search className="size-3.5 shrink-0 text-text-faint" aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Find a conversation"
              aria-label="Find a conversation"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-text placeholder:text-text-faint focus:outline-none [&::-webkit-search-cancel-button]:hidden"
            />
          </label>
        ) : null}
      </div>

      <ul className="min-h-0 flex-1 overflow-y-auto border-t border-line-bright/25 p-2">
        {conversations.length === 0 ? <li className="px-3 py-6 text-center text-[13px] text-text-dim">No conversations yet — ask her anything.</li> : null}
        {conversations.length > 0 && shown.length === 0 ? <li className="px-3 py-6 text-center text-[13px] text-text-dim">Nothing matches “{query.trim()}”.</li> : null}
        {shown.map((entry) => {
          const active = entry.id === nova.conversationId;
          return (
            <li key={entry.id} className={clsx('group flex items-center rounded-2xl transition-colors', active ? 'bg-signal/10' : 'hover:bg-panel-raised/70')}>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  nova.setConversationId(entry.id);
                  onPick();
                }}
                className="flex min-w-0 flex-1 items-center gap-3 px-2.5 py-2 text-left"
              >
                <span className={clsx('size-2 shrink-0 rounded-full', active ? 'bg-signal' : 'bg-line-bright')} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className={clsx('block truncate text-[13px] font-semibold', active ? 'text-signal' : 'text-text')}>{entry.title || 'Untitled'}</span>
                  <span className="tabular block truncate text-[11px] text-text-faint">
                    {entry.messageCount} message{entry.messageCount === 1 ? '' : 's'} · {formatRelativeTime(entry.updatedAt)}
                  </span>
                </span>
              </button>
              <button
                type="button"
                title="Delete this conversation"
                onClick={() => nova.remove.mutate(entry.id)}
                className="mr-1.5 grid size-8 shrink-0 place-items-center rounded-full text-text-faint opacity-0 transition-opacity group-hover:opacity-100 hover:bg-state-failed/12 hover:text-state-failed focus-visible:opacity-100 pointer-coarse:opacity-100"
              >
                <Trash2 size={14} aria-hidden />
                <span className="sr-only">Delete {entry.title || 'this conversation'}</span>
              </button>
            </li>
          );
        })}
      </ul>

      <div className="border-t border-line-bright/25 p-2">
        <details className="group/memory rounded-2xl">
          <summary className="flex cursor-pointer list-none items-center gap-3 rounded-2xl px-2.5 py-2 text-[13px] font-medium text-text-dim transition-colors hover:bg-panel-raised/70 hover:text-text [&::-webkit-details-marker]:hidden">
            <span className="grid size-8 shrink-0 place-items-center rounded-full border border-line-bright/50 bg-panel-raised/60">
              <Brain size={15} aria-hidden />
            </span>
            What Nova remembers
            <ChevronDown size={14} className="ml-auto text-text-faint transition-transform group-open/memory:rotate-180" aria-hidden />
          </summary>
          <div className="max-h-56 overflow-y-auto px-2 pt-1 pb-2">
            <MemoryPanel />
          </div>
        </details>
        {/* The camera's switch: with the full-screen surface gone, this menu is
            where controlling the lab with a hand is turned on. */}
        <div className="overflow-hidden rounded-2xl">
          <GestureNote />
        </div>
        {conversations.length > 0 ? <ClearHistory onCleared={onPick} /> : null}
      </div>
    </div>
  );
}


/** What the header's menu button says it is showing. */
function titleOf(
  nova: ReturnType<typeof useNovaContext>,
  conversations: { id: string; title?: string | null }[],
): string {
  if (!nova.conversationId) return 'New conversation';
  const found = conversations.find((entry) => entry.id === nova.conversationId);
  return found?.title || 'Untitled';
}

/** The brain. No microphone on the web (ADR 0040), so no level to follow. */
function LiveBrain({ state, zoom }: { state: NovaState; zoom: number | null }) {
  return <MemoryBrain state={state} level={0} zoom={zoom} />;
}

/**
 * Clear all history — every conversation, after one confirmation. What Nova
 * learned is not a conversation and stays; one still answering is kept and
 * said so.
 */
function ClearHistory({ onCleared }: { onCleared: () => void }) {
  const nova = useNovaContext();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const count = nova.conversations.data?.data.length ?? 0;

  const clear = async () => {
    const outcome = await api.nova.clearConversations().catch((error: Error) => {
      setResult(error.message);
      return null;
    });
    setAsking(false);
    if (!outcome) return;
    nova.setConversationId(null);
    nova.setLive(null);
    await queryClient.invalidateQueries({ queryKey: ['nova'] });
    if (outcome.skipped > 0)
      setResult(`Deleted ${outcome.deleted}; kept ${outcome.skipped} still answering.`);
    else onCleared();
  };

  return (
    <div className="px-1 pt-1">
      {asking ? (
        <div className="flex items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 text-text-dim">
            Delete all {count} conversations? What she learned is kept.
          </span>
          <button
            type="button"
            onClick={() => setAsking(false)}
            className="rounded-full px-3 py-1.5 font-medium text-text-dim hover:bg-panel-raised/70 hover:text-text"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void clear()}
            className="rounded-full bg-state-failed px-3 py-1.5 font-semibold text-ink hover:bg-state-failed/90"
          >
            Delete all
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => {
            setResult(null);
            setAsking(true);
          }}
          className="flex w-full items-center gap-3 rounded-2xl px-1.5 py-2 text-left text-[13px] font-medium text-text-faint transition-colors hover:bg-state-failed/8 hover:text-state-failed"
        >
          <span className="grid size-8 shrink-0 place-items-center rounded-full">
            <Trash2 size={15} aria-hidden />
          </span>
          Clear all history
        </button>
      )}
      {result ? <p className="mt-1 text-xs text-text-faint">{result}</p> : null}
    </div>
  );
}
