import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import type { SpeechBenchmark } from '@modules/audio-route';
import { DEFAULT_VOICES, type KokoroBuild, type SpeechEngine } from '@/lib/voice/models';

/**
 * How long a quiet stretch after speech ends what was said, in seconds. A
 * fixed 0.6 s answered half-sentences — a breath is longer — so it is the
 * operator's call now: shorter answers sooner, longer lets a thought finish.
 */
export const PAUSE_CHOICES = [0.8, 1.2, 1.6, 2, 2.5, 3] as const;
export const DEFAULT_PAUSE_SECONDS = 1.2;

/** How fast she speaks; 1 is the model's own pace. */
export const RATE_CHOICES = [0.85, 1, 1.15, 1.3, 1.5] as const;
export const DEFAULT_SPEECH_RATE = 1;

/**
 * Nova's voice and ears on *this* phone — the only place she speaks and
 * hears (ADR 0040), and chosen per device, since that is where they run.
 * The models themselves are files in the app's storage; this holds only the
 * choices and what the speed test measured.
 */
interface DeviceVoiceState {
  /** Which synthesiser speaks: Piper (fastest), Supertonic (natural and quick) or Kokoro (most human, if this phone keeps up). */
  speech: SpeechEngine;
  /** Which Kokoro file: compact int8, or fp32 — bigger, and faster on a phone. */
  kokoroBuild: KokoroBuild;
  voices: Record<SpeechEngine, { en: string; hi: string }>;
  /** The last speed test per engine on this phone. */
  measured: Partial<Record<SpeechEngine, SpeechBenchmark & { at: string }>>;
  /** Quiet that ends an utterance, in seconds (`PAUSE_CHOICES`). */
  pauseSeconds: number;
  /** Speaking speed (`RATE_CHOICES`). */
  speechRate: number;
  set: (patch: Partial<Omit<DeviceVoiceState, 'set' | 'setVoice' | 'setMeasured'>>) => void;
  setVoice: (engine: SpeechEngine, language: 'en' | 'hi', id: string) => void;
  setMeasured: (engine: SpeechEngine, result: SpeechBenchmark) => void;
}

export const useDeviceVoiceStore = create<DeviceVoiceState>()(
  persist(
    (set) => ({
      speech: 'piper',
      kokoroBuild: 'compact',
      voices: DEFAULT_VOICES,
      measured: {},
      pauseSeconds: DEFAULT_PAUSE_SECONDS,
      speechRate: DEFAULT_SPEECH_RATE,
      set: (patch) => set(patch),
      setVoice: (engine, language, id) =>
        set((state) => ({ voices: { ...state.voices, [engine]: { ...state.voices[engine], [language]: id } } })),
      setMeasured: (engine, result) =>
        set((state) => ({ measured: { ...state.measured, [engine]: { ...result, at: new Date().toISOString() } } })),
    }),
    {
      name: 'nova.device-voice',
      storage: createJSONStorage(() => AsyncStorage),
      version: 2,
      // Version 0 could choose "The lab" for either side; there is no lab
      // voice any more, so that choice becomes the phone's default.
      migrate: (persisted, version) => {
        const state = (persisted ?? {}) as Record<string, unknown>;
        if (version < 1) {
          if (state['speech'] !== 'kokoro' && state['speech'] !== 'piper') state['speech'] = 'piper';
          delete state['hearing'];
        }
        // Version 2 added Supertonic and Kokoro's fp32 build: an engine the
        // stored voices never heard of starts on its defaults.
        if (version < 2) {
          state['voices'] = { ...DEFAULT_VOICES, ...((state['voices'] as object | undefined) ?? {}) };
          state['kokoroBuild'] = 'compact';
        }
        return state as unknown as DeviceVoiceState;
      },
    },
  ),
);
