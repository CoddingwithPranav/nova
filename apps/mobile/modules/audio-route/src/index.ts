import { requireOptionalNativeModule } from 'expo';

/** What `addListener` returns — only `remove()` is used. */
export interface EventSubscription {
  remove(): void;
}

/**
 * The typed face of `modules/audio-route` (Kotlin). Optional, so Expo Go —
 * which cannot carry a local native module — loads the app with voice
 * reported as unavailable instead of crashing at import.
 */

export type RouteKind = 'bluetooth' | 'wired' | 'speaker' | 'earpiece' | 'other';

export interface AudioRoute {
  /** Stable across reconnects: kind plus the device address or name. */
  id: string;
  name: string;
  kind: RouteKind;
  active: boolean;
}

interface AudioRouteEvents {
  onRoutesChanged(event: { routes: AudioRoute[] }): void;
  onSpeaking(event: { speaking: boolean }): void;
  onMediaButton(event: { key: number }): void;
  onError(event: { message: string }): void;
  /** A button on the "Nova is listening" notification: stop her, or end voice. */
  onNotificationAction(event: { action: 'stop' | 'end' }): void;
  /** On-device hearing: the words so far, as they change. Empty when an utterance is abandoned. */
  onPartial(event: { text: string }): void;
  /** On-device hearing: an utterance ended, with what was said. */
  onFinal(event: { text: string }): void;
  /** The microphone's RMS, ~12 times a second. */
  onLevel(event: { rms: number }): void;
  onModelProgress(event: { id: string; fraction: number }): void;
}

/** One on-device synthesiser, as `src/lib/voice/models.ts` describes it. */
export interface SpeechEngineSpec {
  kind: 'kokoro' | 'piper' | 'supertonic';
  /** Absolute directory of the unpacked model. */
  dir: string;
  /** The .onnx file inside it. */
  model: string;
  lexicon?: string;
  lang?: string;
  sid?: number;
  gain?: number;
  /** Supertonic's flow-matching steps (default 4). */
  steps?: number;
}

export interface SpeechBenchmark {
  /** Milliseconds from asking to the first audio. */
  firstMs: number;
  /** Seconds of work per second of speech: under 1 keeps up. */
  rtf: number;
  seconds: number;
  /** Milliseconds spent loading the model first — zero once it is loaded. */
  loadMs?: number;
}

interface NativeAudioRoute {
  listRoutes(): AudioRoute[];
  setRoute(id: string | null): boolean;
  startVoice(): boolean;
  stopVoice(): void;
  playFlush(): void;
  updateVoiceNotification(title: string, text: string, speaking: boolean): void;
  modelsRoot(): string;
  modelsInstalled(): string[];
  removeModel(id: string): void;
  downloadModel(id: string, url: string, sha256: string): Promise<boolean>;
  configureSpeech(voices: Record<string, SpeechEngineSpec>, speed: number): void;
  speak(text: string, language: string): void;
  stopSpeaking(): void;
  warmSpeech(): void;
  benchmarkSpeech(spec: SpeechEngineSpec, text: string, speed: number): Promise<SpeechBenchmark>;
  previewSpeech(spec: SpeechEngineSpec, text: string): Promise<boolean>;
  stopPreview(): void;
  startListening(dir: string, endSilence: number, accurateDir: string | null): Promise<boolean>;
  stopListening(): void;
  setListening(open: boolean): void;
  addListener<K extends keyof AudioRouteEvents>(name: K, listener: AudioRouteEvents[K]): EventSubscription;
}

const native = requireOptionalNativeModule<NativeAudioRoute>('AudioRoute');

/** False in Expo Go and on iOS for now: voice needs the Android dev build or APK. */
export const voiceSupported = native !== null && process.env.EXPO_OS === 'android';

export const AudioRouteModule = {
  listRoutes: (): AudioRoute[] => native?.listRoutes() ?? [],
  setRoute: (id: string | null): boolean => native?.setRoute(id) ?? false,
  startVoice: (): boolean => native?.startVoice() ?? false,
  stopVoice: (): void => native?.stopVoice(),
  playFlush: (): void => native?.playFlush(),
  updateVoiceNotification: (title: string, text: string, speaking: boolean): void =>
    native?.updateVoiceNotification(title, text, speaking),
  modelsRoot: (): string => native?.modelsRoot() ?? '',
  modelsInstalled: (): string[] => native?.modelsInstalled() ?? [],
  removeModel: (id: string): void => native?.removeModel(id),
  downloadModel: (id: string, url: string, sha256: string): Promise<boolean> =>
    native ? native.downloadModel(id, url, sha256) : Promise.reject(new Error('On-device voice needs the Android app')),
  configureSpeech: (voices: Record<string, SpeechEngineSpec>, speed: number): void => native?.configureSpeech(voices, speed),
  speak: (text: string, language: string): void => native?.speak(text, language),
  stopSpeaking: (): void => native?.stopSpeaking(),
  warmSpeech: (): void => native?.warmSpeech(),
  benchmarkSpeech: (spec: SpeechEngineSpec, text: string, speed = 1): Promise<SpeechBenchmark> =>
    native ? native.benchmarkSpeech(spec, text, speed) : Promise.reject(new Error('On-device voice needs the Android app')),
  previewSpeech: (spec: SpeechEngineSpec, text: string): Promise<boolean> =>
    native ? native.previewSpeech(spec, text) : Promise.reject(new Error('On-device voice needs the Android app')),
  stopPreview: (): void => native?.stopPreview(),
  /** `accurateDir`: parakeet's directory, for a second read of each utterance — or null for the live words alone. */
  startListening: (dir: string, endSilence: number, accurateDir: string | null = null): Promise<boolean> =>
    native ? native.startListening(dir, endSilence, accurateDir) : Promise.reject(new Error('On-device voice needs the Android app')),
  stopListening: (): void => native?.stopListening(),
  setListening: (open: boolean): void => native?.setListening(open),
  addListener<K extends keyof AudioRouteEvents>(name: K, listener: AudioRouteEvents[K]): EventSubscription | null {
    return native?.addListener(name, listener) ?? null;
  },
};
