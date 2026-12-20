'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  WEB_DEFAULT_PIPER,
  WEB_SUPERTONIC_MODEL_ID,
  adjustPlan,
  allWebVoiceModels,
  isShutdownCommand,
  planWebVoice,
  speechLanguageOf,
  webVoiceModel,
  webVoiceModelsFor,
  type WebHearingModelId,
  type WebSpeaker,
  type WebSpeakingSteps,
  type WebVoiceMeasurement,
  type WebVoicePlan,
} from '@homelab/shared';
import { SentenceStream, SETTLE_AFTER_MS, speakable } from '@homelab/voice';
import { useNovaContext } from '@/components/nova/nova-provider';
import { Ears, Microphone, Phonemizer, Player, Voice, measure, modelOrThrow } from '@/lib/voice/engine';
import { download, isStored, remove } from '@/lib/voice/model-store';

/**
 * Nova's voice in the browser (`docs/nova-voice.md`, In the browser).
 *
 * Everything runs here, in this tab: the models come from Hugging Face into
 * the browser's Cache Storage, and sherpa-onnx's WebAssembly build speaks and
 * hears on the CPU. The lab's server only sees the words, as a typed turn
 * would arrive — so every card, the transcript and Activity work exactly as
 * they do for typing.
 *
 * **Auto** picks the models from what the browser says about the machine
 * (`planWebVoice`), downloads them, and then times one sentence through the
 * voice and back through the ears (`adjustPlan`): a voice that cannot make
 * speech faster than it plays is swapped for Piper, and the plan is kept per
 * browser so the measurement runs once. **Manual** uses exactly what the
 * operator picked.
 *
 * Half-duplex, as on the phone: while Nova thinks or speaks the microphone's
 * audio is dropped and the recogniser reset, so she does not answer her own
 * voice. Stop (or "Nova, shut down") ends it.
 */

const SETTINGS_KEY = 'homelab.nova.webVoice';
const PLAN_KEY = 'homelab.nova.webVoice.plan';

export interface WebVoiceSettings {
  mode: 'auto' | 'manual';
  /** Manual choices; ignored in auto. */
  hearing: WebHearingModelId;
  speaker: WebSpeaker;
  steps: WebSpeakingSteps;
  /** Always the operator's: which voice speaks. */
  piperEn: string;
  piperHi: string;
  supertonicSid: number;
  speed: number;
  /** Seconds of quiet that end an utterance. */
  endSilence: number;
  /** Speak replies while talking. Off makes it dictation into the composer. */
  speak: boolean;
}

const DEFAULT_SETTINGS: WebVoiceSettings = {
  mode: 'auto',
  hearing: 'zipformer-kroko-en',
  speaker: 'piper',
  steps: 4,
  piperEn: WEB_DEFAULT_PIPER.en,
  piperHi: WEB_DEFAULT_PIPER.hi,
  supertonicSid: 0,
  speed: 1,
  endSilence: 1.2,
  speak: true,
};

interface StoredPlan {
  plan: WebVoicePlan;
  measured: (WebVoiceMeasurement & { heard: string }) | null;
  at: number;
}

export type VoicePhase = 'idle' | 'downloading' | 'loading' | 'measuring' | 'ready' | 'error';
export type TalkState = 'off' | 'listening' | 'hearing' | 'waiting' | 'speaking';

export interface DownloadProgress {
  modelId: string;
  label: string;
  received: number;
  total: number;
}

interface WebVoiceValue {
  settings: WebVoiceSettings;
  update: (patch: Partial<WebVoiceSettings>) => void;
  /** What will run: the auto plan, or the manual picks. */
  effective: WebVoicePlan;
  planned: StoredPlan | null;
  installed: Record<string, boolean>;
  phase: VoicePhase;
  progress: DownloadProgress | null;
  error: string | null;
  /** Download what is missing, load the engines, and (auto) measure. */
  prepare: () => Promise<boolean>;
  /** Forget the measurement and run it again. */
  remeasure: () => Promise<void>;
  removeModel: (id: string) => Promise<void>;
  talk: TalkState;
  partial: string;
  toggleTalk: () => Promise<void>;
  /** Speak one sentence now, for the settings' Test button. */
  test: () => Promise<void>;
}

const WebVoiceContext = createContext<WebVoiceValue | null>(null);

export function useWebVoice(): WebVoiceValue {
  const value = useContext(WebVoiceContext);
  if (!value) throw new Error('useWebVoice outside WebVoiceProvider');
  return value;
}

function readJson<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Site data blocked — the choice lasts this visit.
  }
}

function capacity() {
  // Rendered on the server first, where there is no machine to ask about.
  if (typeof navigator === 'undefined') return { cores: 0, memoryGb: null };
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return { cores: navigator.hardwareConcurrency || 0, memoryGb: typeof memory === 'number' ? memory : null };
}

/** A stored setting is merged over the defaults, and a voice that no longer exists falls back. */
function loadSettings(): WebVoiceSettings {
  const stored = readJson<Partial<WebVoiceSettings>>(SETTINGS_KEY) ?? {};
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  if (webVoiceModel(merged.piperEn)?.language !== 'en') merged.piperEn = DEFAULT_SETTINGS.piperEn;
  if (webVoiceModel(merged.piperHi)?.language !== 'hi') merged.piperHi = DEFAULT_SETTINGS.piperHi;
  if (webVoiceModel(merged.hearing)?.role !== 'hear') merged.hearing = DEFAULT_SETTINGS.hearing;
  return merged;
}

export function WebVoiceProvider({ children }: { children: React.ReactNode }) {
  const nova = useNovaContext();
  const [settings, setSettings] = useState<WebVoiceSettings>(DEFAULT_SETTINGS);
  const [planned, setPlanned] = useState<StoredPlan | null>(null);
  const [installed, setInstalled] = useState<Record<string, boolean>>({});
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [talk, setTalk] = useState<TalkState>('off');
  const [partial, setPartial] = useState('');

  useEffect(() => {
    setSettings(loadSettings());
    setPlanned(readJson<StoredPlan>(PLAN_KEY));
  }, []);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const update = useCallback((patch: Partial<WebVoiceSettings>) => {
    setSettings((current) => {
      const next = { ...current, ...patch };
      writeJson(SETTINGS_KEY, next);
      return next;
    });
  }, []);

  const effective = useMemo<WebVoicePlan>(() => {
    if (settings.mode === 'manual') {
      return { tier: 'standard', hearing: settings.hearing, speaker: settings.speaker, steps: settings.steps };
    }
    return planned?.plan ?? planWebVoice(capacity());
  }, [settings, planned]);

  const refreshInstalled = useCallback(async () => {
    const entries = await Promise.all(allWebVoiceModels().map(async (model) => [model.id, await isStored(model)] as const));
    setInstalled(Object.fromEntries(entries));
  }, []);
  useEffect(() => {
    void refreshInstalled();
  }, [refreshInstalled]);

  // ─── Engines ──────────────────────────────────────────────────────────────
  const engines = useRef<{
    ears: Ears | null;
    voices: Map<string, Voice>;
    phonemizer: Phonemizer | null;
    player: Player | null;
    mic: Microphone | null;
  }>({ ears: null, voices: new Map(), phonemizer: null, player: null, mic: null });

  const fetchModel = useCallback(async (id: string) => {
    const model = modelOrThrow(id);
    if (await isStored(model)) return;
    setPhase('downloading');
    setProgress({ modelId: id, label: model.label, received: 0, total: 1 });
    await download(model, (received, total) => setProgress({ modelId: id, label: model.label, received, total }));
    setInstalled((current) => ({ ...current, [id]: true }));
    setProgress(null);
  }, []);

  const voiceFor = useCallback(
    async (id: string): Promise<Voice> => {
      const held = engines.current.voices.get(id);
      if (held) return held;
      await fetchModel(id);
      const voice = await Voice.load(modelOrThrow(id));
      engines.current.voices.set(id, voice);
      if (voice.model.speaker === 'piper' && !engines.current.phonemizer) engines.current.phonemizer = new Phonemizer();
      return voice;
    },
    [fetchModel],
  );

  const earsFor = useCallback(
    async (id: string): Promise<Ears> => {
      const held = engines.current.ears;
      if (held && held.model.id === id) return held;
      held?.close();
      engines.current.ears = null;
      await fetchModel(id);
      const ears = await Ears.load(modelOrThrow(id), settingsRef.current.endSilence);
      engines.current.ears = ears;
      return ears;
    },
    [fetchModel],
  );

  /** The voice for the plan's English, freeing any other loaded voice of a different engine. */
  const englishVoiceId = (plan: WebVoicePlan) => (plan.speaker === 'supertonic' ? WEB_SUPERTONIC_MODEL_ID : settingsRef.current.piperEn);

  const preparing = useRef<Promise<boolean> | null>(null);

  const prepare = useCallback(async (): Promise<boolean> => {
    if (preparing.current) return preparing.current;
    const run = (async () => {
      setError(null);
      try {
        let plan = effective;
        for (const id of webVoiceModelsFor(plan, settingsRef.current)) await fetchModel(id);
        setPhase('loading');
        let ears = await earsFor(plan.hearing);
        let voice = await voiceFor(englishVoiceId(plan));

        if (settingsRef.current.mode === 'auto' && !planned?.measured) {
          setPhase('measuring');
          await engines.current.phonemizer?.ready;
          const measured = await measure(voice, ears, engines.current.phonemizer, { sid: settingsRef.current.supertonicSid, steps: plan.steps });
          const adjusted = adjustPlan(plan, measured);
          const stored: StoredPlan = { plan: adjusted, measured, at: Date.now() };
          writeJson(PLAN_KEY, stored);
          setPlanned(stored);
          if (adjusted.speaker !== plan.speaker || adjusted.hearing !== plan.hearing) {
            // The machine could not keep up: fetch what it can, and free what it could not run.
            for (const id of webVoiceModelsFor(adjusted, settingsRef.current)) await fetchModel(id);
            setPhase('loading');
            if (adjusted.speaker !== plan.speaker) {
              engines.current.voices.get(englishVoiceId(plan))?.close();
              engines.current.voices.delete(englishVoiceId(plan));
            }
            ears = await earsFor(adjusted.hearing);
            voice = await voiceFor(englishVoiceId(adjusted));
          }
          plan = adjusted;
        }
        void ears;
        void voice;
        setPhase('ready');
        return true;
      } catch (failure) {
        setPhase('error');
        setProgress(null);
        setError(failure instanceof Error ? failure.message : String(failure));
        return false;
      } finally {
        preparing.current = null;
      }
    })();
    preparing.current = run;
    return run;
  }, [effective, planned, fetchModel, earsFor, voiceFor]);

  const remeasure = useCallback(async () => {
    writeJson(PLAN_KEY, null);
    setPlanned(null);
    for (const voice of engines.current.voices.values()) voice.close();
    engines.current.voices.clear();
    engines.current.ears?.close();
    engines.current.ears = null;
    setPhase('idle');
  }, []);

  const removeModel = useCallback(
    async (id: string) => {
      const model = modelOrThrow(id);
      engines.current.voices.get(id)?.close();
      engines.current.voices.delete(id);
      if (engines.current.ears?.model.id === id) {
        engines.current.ears.close();
        engines.current.ears = null;
      }
      const kept = allWebVoiceModels().filter((other) => installed[other.id]);
      await remove(model, kept);
      await refreshInstalled();
      setPhase('idle');
    },
    [installed, refreshInstalled],
  );

  // ─── Speaking ─────────────────────────────────────────────────────────────
  const queue = useRef<Promise<void>>(Promise.resolve());
  const generation = useRef(0);
  /** Sentences queued and not yet handed to the player — she is still about to speak. */
  const pending = useRef(0);
  const speaking = () => pending.current > 0 || Boolean(engines.current.player?.playing);

  const speakSentence = useCallback(
    (sentence: string) => {
      const text = speakable(sentence);
      if (!text) return;
      const mine = generation.current;
      setTalk((current) => (current === 'off' ? current : 'speaking'));
      pending.current += 1;
      queue.current = queue.current.then(async () => {
        if (mine !== generation.current) return;
        try {
          const language = speechLanguageOf(text);
          const current = settingsRef.current;
          const plan = effective;
          const id = plan.speaker === 'supertonic' ? WEB_SUPERTONIC_MODEL_ID : language === 'hi' ? current.piperHi : current.piperEn;
          const voice = await voiceFor(id);
          const clip = await voice.speak(
            { text, language, sid: current.supertonicSid, steps: plan.steps, speed: current.speed },
            engines.current.phonemizer,
          );
          if (mine !== generation.current) return;
          engines.current.player ??= new Player();
          engines.current.player.play(clip);
          // A sentence that spoke clears an earlier one's failure.
          setError(null);
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
          if (mine === generation.current) pending.current = Math.max(0, pending.current - 1);
          if (!speaking()) quiet.current?.();
        }
      });
    },
    [effective, voiceFor],
  );

  /** Silence now, and drop every sentence still waiting. */
  const hush = useCallback(() => {
    generation.current += 1;
    pending.current = 0;
    engines.current.player?.stop();
    queue.current = Promise.resolve();
  }, []);

  // Follow the live turn's text and speak it a sentence at a time.
  const stream = useRef(new SentenceStream({ opening: true }));
  const spoken = useRef<{ startedAt: number | null; length: number }>({ startedAt: null, length: 0 });
  const live = nova.live;
  useEffect(() => {
    if (talk === 'off' || !settings.speak || !live) return;
    const seen = spoken.current;
    if (seen.startedAt !== live.startedAt) {
      stream.current.reset();
      spoken.current = { startedAt: live.startedAt, length: 0 };
    }
    const text = live.text;
    const fresh = text.length >= spoken.current.length ? text.slice(spoken.current.length) : text;
    spoken.current.length = text.length;
    for (const sentence of stream.current.push(fresh)) speakSentence(sentence);
    if (live.status !== 'streaming') {
      for (const sentence of stream.current.flush()) speakSentence(sentence);
      return;
    }
    const timer = window.setTimeout(() => {
      for (const sentence of stream.current.settle()) speakSentence(sentence);
    }, SETTLE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [live, talk, settings.speak, speakSentence]);

  // ─── Listening ────────────────────────────────────────────────────────────
  /** Set while talking: what to do when she has finished speaking. */
  const quiet = useRef<(() => void) | null>(null);
  const busy = nova.state !== 'idle';
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const talkRef = useRef(talk);
  talkRef.current = talk;

  const stopTalking = useCallback(() => {
    quiet.current = null;
    engines.current.mic?.close();
    engines.current.mic = null;
    hush();
    setPartial('');
    setTalk('off');
  }, [hush]);

  const onHeard = useCallback(
    (text: string) => {
      setPartial('');
      const said = text.trim();
      if (!said || busyRef.current || speaking()) return;
      if (isShutdownCommand(said)) {
        stopTalking();
        return;
      }
      setTalk('waiting');
      void nova.ask(said);
    },
    [nova, stopTalking],
  );

  const toggleTalk = useCallback(async () => {
    if (talkRef.current !== 'off') {
      stopTalking();
      return;
    }
    // Both audio contexts now, inside the click: after the download they
    // would start suspended (autoplay policy), deaf and mute.
    const capture = new AudioContext();
    engines.current.player ??= new Player();
    engines.current.player.resume();
    const ok = await prepare();
    if (!ok) {
      void capture.close();
      return;
    }
    try {
      const ears = engines.current.ears;
      if (!ears) throw new Error('The ears did not load');
      engines.current.player ??= new Player();
      quiet.current = () => {
        if (speaking()) return;
        engines.current.ears?.reset();
        if (talkRef.current !== 'off' && !busyRef.current) setTalk('listening');
      };
      engines.current.player.onQuiet(() => quiet.current?.());
      ears.on({
        partial: (text) => {
          if (busyRef.current || speaking()) return;
          setPartial(text);
          setTalk(text ? 'hearing' : 'listening');
        },
        heard: onHeard,
        error: (message) => setError(message),
      });
      setError(null);
      engines.current.mic = await Microphone.open(capture, (samples) => {
        // Half-duplex: her own voice is not a question.
        if (busyRef.current || speaking()) return;
        engines.current.ears?.feed(samples);
      });
      setTalk('listening');
    } catch (failure) {
      if (!engines.current.mic) void capture.close();
      stopTalking();
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [prepare, onHeard, stopTalking]);

  // A turn that ends with nothing to say (or with speech off) reopens the ears.
  useEffect(() => {
    if (talk === 'off') return;
    if (busy) {
      engines.current.ears?.reset();
      if (talk !== 'speaking') setTalk('waiting');
      return;
    }
    if (!speaking() && talk !== 'listening' && talk !== 'hearing') {
      engines.current.ears?.reset();
      setTalk('listening');
    }
  }, [busy, talk]);

  // Stop from the composer silences her too.
  useEffect(() => {
    if (live?.status === 'stopped') hush();
  }, [live?.status, hush]);

  const test = useCallback(async () => {
    engines.current.player ??= new Player();
    engines.current.player.resume();
    const ok = await prepare();
    if (!ok) return;
    hush();
    speakSentence('Hello, I am Nova. This is how I sound in this browser.');
  }, [prepare, hush, speakSentence]);

  useEffect(
    () => () => {
      const held = engines.current;
      held.mic?.close();
      held.ears?.close();
      for (const voice of held.voices.values()) voice.close();
      held.phonemizer?.close();
      held.player?.close();
    },
    [],
  );

  const value = useMemo<WebVoiceValue>(
    () => ({
      settings,
      update,
      effective,
      planned,
      installed,
      phase,
      progress,
      error,
      prepare,
      remeasure,
      removeModel,
      talk,
      partial,
      toggleTalk,
      test,
    }),
    [settings, update, effective, planned, installed, phase, progress, error, prepare, remeasure, removeModel, talk, partial, toggleTalk, test],
  );

  return <WebVoiceContext.Provider value={value}>{children}</WebVoiceContext.Provider>;
}
