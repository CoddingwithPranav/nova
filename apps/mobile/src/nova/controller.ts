import { micLabel, storedHoldsTurn, type NovaConversationDto, type NovaEvent, type NovaSaveAnswer, type VoiceStatus } from '@homelab/shared';
import { fetch as streamingFetch } from 'expo/fetch';
import { router } from 'expo-router';
import { PermissionsAndroid, Platform } from 'react-native';

import { AudioRouteModule, voiceSupported, type AudioRoute } from '@modules/audio-route';
import { apiClient, apiUrl, authHeaders } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';
import { queryClient } from '@/api/queryClient';
import { voiceUrlOf } from '@/config/server';
import { chooseRoute } from '@/lib/audio/routing';
import { readEvents } from '@/lib/nova/sse';
import { signalBrain } from '@/nova/brainSignals';
import { beginTurn, EMPTY_TURN, failTurn, reduceTurn, stopTurn } from '@/lib/nova/turn';
import { VoiceClient, type VoiceAudio, type VoiceSocket } from '@/lib/nova/voiceClient';
import { deviceVoiceReady, nativeDevice } from '@/lib/voice/device';
import type { OrbState } from '@/widgets/draw';
import { showOrbState } from '@/widgets/task';
import { useAuthStore } from '@/stores/authStore';
import { useNovaStore } from '@/stores/novaStore';
import { usePrefsStore } from '@/stores/prefsStore';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * Nova's session on the phone — one, outside React, so voice keeps running
 * while the operator moves between the chat, Files and Performance.
 *
 * Two transports and one vocabulary. A typed turn with voice off streams over
 * `POST …/messages` (SSE), exactly as the dashboard's does; with voice on,
 * everything — spoken turns, typed turns and every card's answer — goes over
 * the voice socket. Either way the events are `NovaEvent`s folded by one
 * reducer, and the stored conversation is read back when a turn ends: the
 * server is authoritative, the live turn is paint.
 */

const store = () => useNovaStore.getState();

let turnAbort: AbortController | null = null;
let followUpAbort: AbortController | null = null;
let voice: VoiceClient | null = null;
let routeSubscriptions: Array<{ remove(): void } | null> = [];

// ─── conversations ──────────────────────────────────────────────────────────

/** The chat screen opened a conversation. */
export function openConversation(id: string): void {
  if (store().conversationId !== id) {
    if (voice) stopVoice();
    turnAbort?.abort();
    store().set({ conversationId: id, turn: EMPTY_TURN, heard: '', said: '', notice: null });
  }
  // Always, voice or not: the socket only *speaks* a follow-up, and this stream
  // is what paints it and reads it back.
  listenForFollowUps(id);
}

/** The chat screen closed. Voice, if on, keeps going; the SSE follow-up stream does not. */
export function leaveConversation(id: string): void {
  if (store().conversationId === id && !voice) {
    followUpAbort?.abort();
    followUpAbort = null;
  }
}

/**
 * Retires a finished live turn once the stored copy holds it.
 *
 * Not on a refetch having happened: React Query notifies a tick after
 * `invalidateQueries` resolves, a refetch can fail, and one can land before
 * the server wrote the reply — each was a reply that blinked out, or stayed
 * hidden until the next question. The chat screen already swaps to the
 * stored copy the moment it holds the turn (`storedHoldsTurn`); this tidies
 * the live copy away after. An error stays: its message exists only here.
 */
async function settle(id: string, startedAt: number): Promise<void> {
  void queryClient.invalidateQueries({ queryKey: ['nova', 'activity', id] });
  for (const wait of [0, 600, 1_500, 3_000]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    const live = store().turn.live;
    if (!live || live.startedAt !== startedAt) break;
    const stored = await queryClient
      .fetchQuery({
        queryKey: ['nova', 'conversation', id],
        queryFn: async () => (await apiClient.get<NovaConversationDto>(ENDPOINTS.nova.conversation(id))).data,
        staleTime: 0,
      })
      .catch(() => null);
    if (stored && storedHoldsTurn(stored.messages, { user: live.user, text: live.text, followUp: live.followUp })) {
      store().setTurn((turn) =>
        turn.live && turn.live.startedAt === startedAt && turn.live.status !== 'streaming' && turn.live.status !== 'error'
          ? { ...turn, live: null }
          : turn,
      );
      break;
    }
  }
  void queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] });
  // The server titles a new conversation a few seconds after its first answer.
  setTimeout(() => void queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] }), 6_000);
}

function dispatch(event: NovaEvent): void {
  // The brain hears what the turn recalled and what it learned, as on the web.
  if (event.type === 'recalled') signalBrain({ type: 'fire', ids: event.ids });
  if (event.type === 'tool_end' && event.ok && (event.name === 'remember' || event.name === 'forget')) {
    void queryClient.invalidateQueries({ queryKey: ['nova', 'brain'] });
  }
  store().setTurn((turn) => reduceTurn(turn, event, Date.now()));
}

// ─── typed turns ────────────────────────────────────────────────────────────

export async function sendTurn(content: string): Promise<void> {
  const id = store().conversationId;
  const text = content.trim();
  if (!id || !text) return;

  if (voice?.connected) {
    store().setTurn((turn) => beginTurn(turn, text, Date.now()));
    voice.say(text);
    return;
  }

  turnAbort?.abort();
  const controller = new AbortController();
  turnAbort = controller;
  const startedAt = Date.now();
  store().setTurn((turn) => beginTurn(turn, text, startedAt));

  try {
    const response = await streamingFetch(apiUrl(ENDPOINTS.nova.messages(id)), {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ content: text }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(messageOf(detail) ?? `The turn failed (${response.status}).`);
    }
    for await (const event of readEvents<NovaEvent>(response)) dispatch(event);
  } catch (error) {
    if (controller.signal.aborted) store().setTurn(stopTurn);
    else store().setTurn((turn) => failTurn(turn, getErrorMessage(error, 'The turn failed.')));
  } finally {
    if (turnAbort === controller) turnAbort = null;
    store().setTurn((turn) => ({ ...turn, mode: 'idle', confirm: null, choose: null, fields: null, save: null }));
    await settle(id, startedAt);
  }
}

function messageOf(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    return typeof parsed.message === 'string' ? parsed.message : null;
  } catch {
    return body ? body.slice(0, 300) : null;
  }
}

/** Mute or unmute Nova's voice for this session. She keeps listening and answering on screen. */
export function setSpeechMuted(muted: boolean): void {
  store().set({ speechMuted: muted });
  voice?.setSpeechMuted(muted);
}

/** Turn the microphone off or on. Voice stays connected — typing and her replies still work. */
export function setMicMuted(muted: boolean): void {
  store().set({ micMuted: muted });
  voice?.setMicMuted(muted);
}

/** Stop Nova. Never gated — stopping is the one thing that must always work. */
export function stopNova(): void {
  const id = store().conversationId;
  if (voice?.connected) {
    voice.stop();
  } else if (id) {
    // The server first: aborting the stream only lands when the turn next
    // emits, and a turn blocked in a tool call emits nothing for minutes.
    void apiClient.post(ENDPOINTS.nova.stop(id)).catch(() => undefined);
    turnAbort?.abort();
  }
  // Whatever the phone is still saying stops too — a socket that is
  // reconnecting took the Stop nowhere, and she kept talking.
  AudioRouteModule.stopSpeaking();
  AudioRouteModule.playFlush();
  store().setTurn(stopTurn);
}

// ─── cards ──────────────────────────────────────────────────────────────────

async function confirmBody(callId: string, body: object): Promise<void> {
  const id = store().conversationId;
  if (!id) return;
  await apiClient.post(ENDPOINTS.nova.confirm(id, callId), body).catch(() => undefined);
}

export function answerConfirm(approved: boolean): void {
  const pending = store().turn.confirm;
  if (!pending) return;
  store().setTurn((turn) => ({ ...turn, confirm: null, mode: 'thinking' }));
  if (voice?.connected) voice.answerConfirm(pending.callId, approved);
  else void confirmBody(pending.callId, { approved });
}

export function answerChoose(toolId: string | null): void {
  const pending = store().turn.choose;
  if (!pending) return;
  store().setTurn((turn) => ({ ...turn, choose: null, mode: 'thinking' }));
  if (voice?.connected) voice.answerChoose(pending.callId, toolId);
  else void confirmBody(pending.callId, { toolId });
}

export function answerFields(values: Record<string, string> | null): void {
  const pending = store().turn.fields;
  if (!pending) return;
  store().setTurn((turn) => ({ ...turn, fields: null, mode: 'thinking' }));
  if (voice?.connected) voice.answerFields(pending.callId, values);
  else void confirmBody(pending.callId, { values });
}

export function answerSave(save: NovaSaveAnswer | null): void {
  const pending = store().turn.save;
  if (!pending) return;
  store().setTurn((turn) => ({ ...turn, save: null, mode: 'thinking' }));
  if (voice?.connected) voice.answerSave(pending.callId, save);
  else void confirmBody(pending.callId, { save });
  void queryClient.invalidateQueries({ queryKey: ['nova', 'conversations'] });
}

// ─── follow-ups ─────────────────────────────────────────────────────────────

/**
 * Nova speaking up on her own when work she started settles. One stream per
 * open conversation, reopened when a proxy or a deploy drops it. With voice
 * on, the socket carries these instead (and speaks them).
 */
function listenForFollowUps(id: string): void {
  followUpAbort?.abort();
  const controller = new AbortController();
  followUpAbort = controller;

  void (async () => {
    let delay = 2_000;
    while (!controller.signal.aborted) {
      let startedAt: number | null = null;
      try {
        const response = await streamingFetch(apiUrl(ENDPOINTS.nova.events(id)), {
          headers: { ...authHeaders(), Accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(String(response.status));
        delay = 2_000;
        for await (const event of readEvents<NovaEvent | { type: 'ping' }>(response)) {
          if (event.type === 'ping') continue;
          // A burst that only saves or ends has nothing to paint.
          if (startedAt === null && (event.type === 'saved' || event.type === 'done')) {
            if (event.type === 'saved') dispatch(event);
            continue;
          }
          if (startedAt === null) {
            startedAt = Date.now();
            const began = startedAt;
            store().setTurn((turn) => beginTurn(turn, '', began, true));
          }
          dispatch(event);
          if (event.type === 'done') {
            const settled = startedAt;
            startedAt = null;
            void settle(id, settled);
          }
        }
      } catch {
        // Dropped, refused or aborted — the loop decides which.
      }
      if (controller.signal.aborted) return;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  })();
}

// ─── voice ──────────────────────────────────────────────────────────────────

/** What the home-screen orb shows for a voice state. */
function orbOf(status: VoiceStatus): OrbState {
  return status === 'listening' || status === 'thinking' || status === 'speaking' ? status : 'idle';
}

const nativeAudio: VoiceAudio = {
  startVoice: () => AudioRouteModule.startVoice(),
  stopVoice: () => AudioRouteModule.stopVoice(),
  playFlush: () => AudioRouteModule.playFlush(),
  onSpeaking: (listener) => unsubscriber(AudioRouteModule.addListener('onSpeaking', ({ speaking }) => listener(speaking))),
  onError: (listener) => unsubscriber(AudioRouteModule.addListener('onError', ({ message }) => listener(message))),
};

function unsubscriber(subscription: { remove(): void } | null): () => void {
  return () => subscription?.remove();
}

/**
 * React Native's WebSocket takes headers as a third argument — the one thing
 * a browser's cannot do, and the reason the phone can authenticate the
 * upgrade with its bearer token.
 */
function createSocket(url: string, token: string): VoiceSocket {
  const Socket = WebSocket as unknown as new (
    url: string,
    protocols: string[] | undefined,
    options: { headers: Record<string, string> },
  ) => VoiceSocket;
  return new Socket(url, undefined, { headers: { Authorization: `Bearer ${token}` } });
}

async function askPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const wanted = [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
  if (Number(Platform.Version) >= 31) wanted.push(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT);
  if (Number(Platform.Version) >= 33) wanted.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  const granted = await PermissionsAndroid.requestMultiple(wanted);
  return granted[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO] === PermissionsAndroid.RESULTS.GRANTED;
}

export function refreshRoutes(): AudioRoute[] {
  const routes = AudioRouteModule.listRoutes();
  store().set({ routes });
  return routes;
}

/** Re-applies the route rule — on start, and whenever a device comes or goes. */
function applyRoute(routes: AudioRoute[]): void {
  const { preferredRouteId, preferBluetooth } = usePrefsStore.getState();
  const target = chooseRoute(routes, preferredRouteId, preferBluetooth);
  if (target) {
    AudioRouteModule.setRoute(target);
    refreshRoutes();
  }
}

/** The operator picked a route by hand; null hands the choice back to Android. */
export function pickRoute(id: string | null): void {
  usePrefsStore.getState().setPreferredRouteId(id);
  AudioRouteModule.setRoute(id);
  refreshRoutes();
}

export async function startVoice(): Promise<void> {
  const id = store().conversationId;
  const { server, token } = useAuthStore.getState();
  if (voice || !id || !server || !token) return;
  if (!voiceSupported) {
    store().set({ notice: 'Voice needs the Android app build (not Expo Go).' });
    return;
  }
  // She speaks and hears only on this phone (ADR 0040): with nothing
  // downloaded there is no voice at all, so say so and go where it is fixed.
  if (!deviceVoiceReady()) {
    store().set({ notice: 'Download Nova’s voice first — Settings → Voice.' });
    router.push('/settings');
    return;
  }
  if (!(await askPermissions())) {
    store().set({ notice: 'Nova needs the microphone to hear you. Allow it in Settings → Apps → Nova.' });
    return;
  }

  // The follow-up stream stays open: the socket speaks a report, but only this
  // stream paints it in the chat and reads it back.
  if (!followUpAbort) listenForFollowUps(id);
  store().set({ voiceOn: true, notice: null, heard: '', said: '', standby: false, speechMuted: false, micMuted: false });

  let spokenStartedAt: number | null = null;
  voice = new VoiceClient(
    // The phone speaks and hears for itself (Settings → Voice).
    { url: voiceUrlOf(server), token, conversationId: id, audio: nativeAudio, createSocket, device: nativeDevice },
    {
      onEvent: (event) => {
        // A turn that arrives with no question in front of it is a follow-up.
        if (spokenStartedAt === null) {
          spokenStartedAt = Date.now();
          const began = spokenStartedAt;
          store().setTurn((turn) => (turn.live?.status === 'streaming' ? turn : beginTurn(turn, '', began, true)));
        }
        dispatch(event);
        if (event.type === 'done') {
          // Kept for the voice screen before the live turn is retired below.
          const reply = store().turn.live?.text;
          if (reply) store().set({ said: reply });
          const settled = store().turn.live?.startedAt ?? spokenStartedAt;
          spokenStartedAt = null;
          void settle(id, settled);
        }
      },
      onTranscript: (text, final) => {
        store().set({ heard: text });
        if (final && text) {
          store().set({ said: '' });
          spokenStartedAt = Date.now();
          const began = spokenStartedAt;
          store().setTurn((turn) => beginTurn(turn, text, began));
        }
      },
      onStatus: (voiceStatus) => {
        store().set({ voiceStatus });
        showStatus();
        void showOrbState(orbOf(voiceStatus));
      },
      onLevel: (level) => store().set({ level }),
      onNotice: (notice) => store().set({ notice }),
      onShutdown: () => stopVoice(),
      onStandby: (on, ignored) => {
        store().set({ standby: on });
        showStatus();
        if (ignored === undefined) return;
        // Heard, but not a turn: the question it opened comes back down.
        spokenStartedAt = null;
        store().setTurn((turn) =>
          turn.live && turn.live.status === 'streaming' && turn.live.user === ignored ? { ...turn, live: null } : turn,
        );
        store().set({ notice: on ? `Not for Nova: “${ignored}” — say “Nova” first.` : null });
      },
    },
  );
  voice.start();

  routeSubscriptions = [
    AudioRouteModule.addListener('onRoutesChanged', ({ routes }) => {
      store().set({ routes });
      applyRoute(routes);
    }),
    // One press of the headset: stop her if she is answering.
    AudioRouteModule.addListener('onMediaButton', () => {
      if (voice?.busy) stopNova();
    }),
    // The buttons on the "Nova is listening" notification — reachable from
    // the lock screen, which is where they matter.
    AudioRouteModule.addListener('onNotificationAction', ({ action }) => {
      if (action === 'end') setTimeout(stopVoice, 0);
      else stopNova();
    }),
  ];
  showStatus();
  applyRoute(refreshRoutes());
}

export function stopVoice(): void {
  for (const subscription of routeSubscriptions) subscription?.remove();
  routeSubscriptions = [];
  voice?.dispose();
  voice = null;
  store().set({ voiceOn: false, voiceStatus: 'idle', level: 0, standby: false });
  void showOrbState('idle');
  const id = store().conversationId;
  if (id && !followUpAbort) listenForFollowUps(id);
}

let lastShown = '';
/**
 * The notification says what she is doing — listening, thinking, speaking, or
 * waiting for her name — so the lock screen answers the question a glance at
 * the orb would. Only written when it changes.
 */
function showStatus(): void {
  if (!voice) return;
  const { voiceStatus, standby } = store();
  const text = micLabel(true, voiceStatus, standby);
  if (text === lastShown) return;
  lastShown = text;
  AudioRouteModule.updateVoiceNotification('Nova', text, voiceStatus === 'speaking');
}

export function isVoiceOn(): boolean {
  return voice !== null;
}
