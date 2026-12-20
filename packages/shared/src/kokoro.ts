/**
 * Kokoro's voice naming, shared by the option set that lists them and the
 * node that speaks with them.
 *
 * A voice id is `<lang><sex>_<name>`: `af_heart` is an American-English
 * female voice, `hm_omega` a Hindi male one. The first letter is also the
 * `lang_code` the server wants, so a voice implies its language and the node
 * only asks for one when the operator wants to override it.
 */

export const KOKORO_LANGUAGES: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'a', label: 'English (American)' },
  { code: 'b', label: 'English (British)' },
  { code: 'h', label: 'Hindi' },
  { code: 'e', label: 'Spanish' },
  { code: 'f', label: 'French' },
  { code: 'i', label: 'Italian' },
  { code: 'j', label: 'Japanese' },
  { code: 'p', label: 'Portuguese (Brazil)' },
  { code: 'z', label: 'Mandarin Chinese' },
];

/** Voices every Kokoro-FastAPI release ships, for a dropdown before the server has been asked. */
export const KOKORO_SEED_VOICES: readonly string[] = [
  'af_heart',
  'af_bella',
  'af_nicole',
  'af_sarah',
  'am_adam',
  'am_michael',
  'bf_emma',
  'bm_george',
  'hf_alpha',
  'hf_beta',
  'hm_omega',
  'hm_psi',
];

export const KOKORO_DEFAULT_VOICE = 'af_heart';

/**
 * The voice ids in a `GET /v1/audio/voices` answer. Older releases list
 * strings; 0.9 lists `{ id, name, … }` objects. Both are read.
 */
export function kokoroVoiceIds(payload: unknown): string[] {
  const voices = payload && typeof payload === 'object' ? (payload as { voices?: unknown }).voices : null;
  if (!Array.isArray(voices)) return [];
  const ids: string[] = [];
  for (const voice of voices) {
    if (typeof voice === 'string') ids.push(voice);
    else if (voice && typeof voice === 'object' && typeof (voice as { id?: unknown }).id === 'string') {
      ids.push((voice as { id: string }).id);
    }
  }
  return ids;
}

/** The `lang_code` a voice id implies, or null for a name that does not follow the convention. */
export function kokoroLanguageOf(voice: string): string | null {
  const code = voice.charAt(0);
  return KOKORO_LANGUAGES.some((language) => language.code === code) ? code : null;
}

/** "hf_alpha" → "Alpha — Hindi, female", for a dropdown. */
export function describeKokoroVoice(voice: string): string {
  const match = /^([a-z])([fm])_([a-z0-9]+)$/i.exec(voice);
  if (!match) return voice;
  const language = KOKORO_LANGUAGES.find((entry) => entry.code === match[1]!.toLowerCase())?.label ?? match[1]!;
  const sex = match[2]!.toLowerCase() === 'f' ? 'female' : 'male';
  const name = match[3]!.charAt(0).toUpperCase() + match[3]!.slice(1);
  return `${name} — ${language}, ${sex}`;
}
