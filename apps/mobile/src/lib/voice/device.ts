import { AudioRouteModule } from '@modules/audio-route';
import { useDeviceVoiceStore } from '@/stores/deviceVoiceStore';

import { ACCURATE_LISTENER_MODEL, LISTENER_MODEL, modelsFor, speechSpecs, type KokoroBuild, type SpeechEngine } from './models';

/**
 * The phone's own voice and ears, as the voice client sees them. An interface
 * so `voiceClient.test.ts` runs without a phone; `nativeDevice` is the real one.
 */
export interface DeviceVoice {
  /**
   * Loads the chosen synthesiser and the recogniser, and says what it managed:
   * each only when every file it needs is installed. The voice client will not
   * start without both — there is no other voice to fall back to (ADR 0040).
   */
  prepare(): Promise<{ speech: SpeechEngine | null; hearing: boolean }>;
  speak(text: string, language: string): void;
  stopSpeaking(): void;
  setListening(open: boolean): void;
  onPartial(listener: (text: string) => void): () => void;
  onFinal(listener: (text: string) => void): () => void;
  onLevel(listener: (rms: number) => void): () => void;
}

/** Parakeet's directory when it is on the phone — every utterance is then read twice, the second time accurately. */
function accurateDirOf(installed: readonly string[], root: string): string | null {
  return installed.includes(ACCURATE_LISTENER_MODEL.id) ? `${root}/${ACCURATE_LISTENER_MODEL.id}` : null;
}

const off = (subscription: { remove(): void } | null) => () => subscription?.remove();

/** Whether every file a choice needs is on the phone. */
export function installedFor(
  engine: SpeechEngine,
  voices: { en: string; hi: string },
  installed: readonly string[],
  build: KokoroBuild = 'compact',
): boolean {
  const needed = modelsFor(engine, voices, build);
  return needed.length > 0 && needed.every((file) => installed.includes(file.id));
}

/** Whether this phone has everything voice needs: the chosen synthesiser and the recogniser. */
export function deviceVoiceReady(): boolean {
  const { speech, voices, kokoroBuild } = useDeviceVoiceStore.getState();
  const installed = AudioRouteModule.modelsInstalled();
  return installedFor(speech, voices[speech], installed, kokoroBuild) && installed.includes(LISTENER_MODEL.id);
}

/**
 * Applies a changed pause or speaking speed to voice that is already on.
 * The pause rebuilds the recogniser (its endpoint rules are fixed when it is
 * made); the speed applies from the next sentence.
 */
export async function retuneVoice(): Promise<void> {
  const { speech, voices, speechRate, pauseSeconds, kokoroBuild } = useDeviceVoiceStore.getState();
  const installed = AudioRouteModule.modelsInstalled();
  const root = AudioRouteModule.modelsRoot();
  if (installedFor(speech, voices[speech], installed, kokoroBuild)) {
    const specs = speechSpecs(speech, voices[speech], root, kokoroBuild);
    if (specs) AudioRouteModule.configureSpeech(specs, speechRate);
  }
  if (installed.includes(LISTENER_MODEL.id)) {
    await AudioRouteModule.startListening(`${root}/${LISTENER_MODEL.id}`, pauseSeconds, accurateDirOf(installed, root)).catch(() => false);
  }
}

export const nativeDevice: DeviceVoice = {
  async prepare() {
    const { speech, voices, speechRate, pauseSeconds, kokoroBuild } = useDeviceVoiceStore.getState();
    const installed = AudioRouteModule.modelsInstalled();
    const root = AudioRouteModule.modelsRoot();

    let engine: SpeechEngine | null = null;
    if (installedFor(speech, voices[speech], installed, kokoroBuild)) {
      const specs = speechSpecs(speech, voices[speech], root, kokoroBuild);
      if (specs) {
        AudioRouteModule.configureSpeech(specs, speechRate);
        AudioRouteModule.warmSpeech();
        engine = speech;
      }
    }
    if (!engine) AudioRouteModule.configureSpeech({}, 1);

    let ears = false;
    if (installed.includes(LISTENER_MODEL.id)) {
      ears = await AudioRouteModule.startListening(`${root}/${LISTENER_MODEL.id}`, pauseSeconds, accurateDirOf(installed, root)).catch(() => false);
    }
    return { speech: engine, hearing: ears };
  },
  speak: (text, language) => AudioRouteModule.speak(text, language),
  stopSpeaking: () => AudioRouteModule.stopSpeaking(),
  setListening: (open) => AudioRouteModule.setListening(open),
  onPartial: (listener) => off(AudioRouteModule.addListener('onPartial', ({ text }) => listener(text))),
  onFinal: (listener) => off(AudioRouteModule.addListener('onFinal', ({ text }) => listener(text))),
  onLevel: (listener) => off(AudioRouteModule.addListener('onLevel', ({ rms }) => listener(rms))),
};
