import { NOVA_VOICES } from '@homelab/shared';

import type { SpeechEngineSpec } from '@modules/audio-route';

/**
 * What the phone can run itself, and where each model comes from.
 *
 * Every file is a sherpa-onnx release asset, pinned by its SHA-256 (the
 * download refuses anything else). The numbers behind the choices, measured
 * with sherpa-onnx 1.13.8 on a laptop at two threads (2026-09-26):
 *
 * - Kokoro int8 multi-lang v1.0 — RTF ~0.70, and the first audio only once a
 *   whole sentence is made (2.7 s for a 3.8 s one). The best voice, and one a
 *   fast phone keeps up with; a Redmi Note 7 will not. Its Hindi voices are in
 *   the same file. English needs `en-us` with the US lexicon: `en-gb` fails.
 * - Piper int8 — RTF ~0.12, first audio ~0.5 s. The voice Nova has on the
 *   server, the same models, so choosing it changes nothing but where it runs.
 * - Supertonic 3 int8 (2026-05-11) — RTF ~0.095 at 4 flow steps (0.29 s for
 *   a 5.3 s sentence), about 7× Kokoro, and a natural voice in 31 languages,
 *   Hindi included, from one model; 10 voices (0–4 female, 5–9 male, by
 *   measured pitch). 2 steps is faster still but clips; 3 is ~20% faster
 *   than 4. Its loudness varies run to run (peaks 0.33–1.57), so the phone
 *   levels each sentence. 44.1 kHz out. On a Redmi Note 7 Pro at 4 steps:
 *   2.1× real time, the same speed as Piper int8 there (2.2×).
 * - Kokoro fp32 multi-lang v1.0 — the same voices as int8, 350 MB, and on an
 *   ARM phone about twice as fast: int8 has no fast kernels there (a Galaxy
 *   S10 measured RTF 1.13 fp32 against 2.42 int8).
 * - Streaming zipformer (kroko, English) — 6.5 s of speech decoded in 0.12 s,
 *   with punctuation. English only: nothing that runs on a phone does Hindi well.
 * - NeMo parakeet-tdt-0.6b-v3 int8 — *accurate hearing*, optional (the
 *   operator, 2026-10-05: "Phonon-2"). Phonon-2 is a 2.1-bit English retrain
 *   of this model, ~5.2% WER on the Open ASR sets, but it ships only for MLX
 *   and its own packed format, which sherpa-onnx cannot load; its base can.
 *   Offline, so it re-reads each utterance once the zipformer hears it end,
 *   and what it reads is what is sent. Not yet measured on a phone.
 */

const RELEASES = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';

export interface ModelFile {
  /** The unpacked directory's name, and the archive's. */
  id: string;
  url: string;
  sha256: string;
  bytes: number;
}

export const LISTENER_MODEL: ModelFile = {
  id: 'sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06',
  url: `${RELEASES}/asr-models/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06.tar.bz2`,
  sha256: 'c8676e5ff9ac2a85296e53ee0fd4d5fb1db6770e7a7647166eeafe349ade6834',
  bytes: 57_267_600,
};

/** The accurate second read of each utterance: Phonon-2's base model, as sherpa-onnx ships it. */
export const ACCURATE_LISTENER_MODEL: ModelFile = {
  id: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
  url: `${RELEASES}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2`,
  sha256: '5793d0fd397c5778d2cf2126994d58e9d56b1be7c04d13c7a15bb1b4eafb16bf',
  bytes: 487_170_055,
};

export const KOKORO_MODEL: ModelFile = {
  id: 'kokoro-int8-multi-lang-v1_0',
  url: `${RELEASES}/tts-models/kokoro-int8-multi-lang-v1_0.tar.bz2`,
  sha256: '4c3052abaa60943a341f193888cf6abd68787dae6ab8ae5c925a706caa247e4e',
  bytes: 132_303_094,
};

/** The same Kokoro in full precision: bigger, and faster on an ARM phone. */
export const KOKORO_FAST_MODEL: ModelFile = {
  id: 'kokoro-multi-lang-v1_0',
  url: `${RELEASES}/tts-models/kokoro-multi-lang-v1_0.tar.bz2`,
  sha256: 'c5f7e2d2caf082bc1d20fb70334a61d99d20b484500aad32e7cf84c128ea3298',
  bytes: 349_906_910,
};

export const SUPERTONIC_MODEL: ModelFile = {
  id: 'sherpa-onnx-supertonic-3-tts-int8-2026-05-11',
  url: `${RELEASES}/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2`,
  sha256: '82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427',
  bytes: 128_774_318,
};

/** Which Kokoro file: the small int8 one, or fp32 — bigger and faster on a phone. */
export type KokoroBuild = 'compact' | 'fast';

const PIPER_FILES: Record<string, { bytes: number; sha256: string }> = {
  'en_GB-alan-medium': { bytes: 21103831, sha256: 'f0b2526c9600657141ccbbe412f6159dceedab5bab4ba4e8857d9443acb50de4' },
  'en_GB-northern_english_male-medium': { bytes: 21100291, sha256: '9b2afdc8f35426f6b2739f255e67841679a52b56d19ece874a1eae208cb88ad1' },
  'en_US-ryan-high': { bytes: 34473341, sha256: 'df13fc140db80fd586e98834cad703a8988c1004748daa068dd07a59e502013e' },
  'en_US-joe-medium': { bytes: 21230019, sha256: '644527f29eca0ada5595d7b6e4daf6388f5ac0c4870b4d42996a6687fcefeb37' },
  'en_US-hfc_male-medium': { bytes: 20984819, sha256: 'a12daed3ba978ffb403dec4afa245d6f114668b370157a022fcc47fa6ca073d8' },
  'en_US-norman-medium': { bytes: 20987233, sha256: 'cb481a514bc213ccf3899391c0f27fdcc4e4b814ec30496f28089a027b5aa01b' },
  'en_US-lessac-high': { bytes: 35022847, sha256: 'f06e85ae07ca11adae6d3b8cedff4b600fa1181a354f1f86779866b86b2fdb33' },
  'en_GB-cori-high': { bytes: 35038210, sha256: '115adb9000159c3a90076fff8ba75ae4d26ccbbc749a444a24dc277b0dad872b' },
  'en_GB-jenny_dioco-medium': { bytes: 20950036, sha256: 'db7ed4edd3c1e28b1afdecd9a77f5cb44db326f687632ffd364be513ec6a11e6' },
  'en_US-amy-medium': { bytes: 21028122, sha256: 'bd23c0aa629eb3719448582f45ede49e8fa6a679061fed5eab16a6a6fd8e7e82' },
  'hi_IN-pratham-medium': { bytes: 20987965, sha256: '20f568c56207c13b9a0d9478aec8b7d1449122e618aeebc7211f6abc942b58b7' },
  'hi_IN-priyamvada-medium': { bytes: 21097319, sha256: '2997c7bbc211e524af83dfdffe7712942f10bd76c079a526af2e09d1f36a92f2' },
  'hi_IN-rohan-medium': { bytes: 21064499, sha256: 'b306822fe16516d3c882e070a7205d781524bd9e8f2d121c3da3e504afe20e05' },
};

export function piperModel(voice: string): ModelFile | null {
  const file = PIPER_FILES[voice];
  if (!file) return null;
  const id = `vits-piper-${voice}-int8`;
  return { id, url: `${RELEASES}/tts-models/${id}.tar.bz2`, ...file };
}

export interface VoiceChoice {
  id: string;
  label: string;
  detail: string;
}

/** Kokoro's voices worth offering, by speaker id in the v1.0 file. */
export const KOKORO_VOICES: Record<'en' | 'hi', Array<VoiceChoice & { sid: number }>> = {
  en: [
    { id: 'af_heart', sid: 3, label: 'Heart', detail: 'American, warm — Kokoro’s best' },
    { id: 'af_bella', sid: 2, label: 'Bella', detail: 'American, bright' },
    { id: 'af_nicole', sid: 6, label: 'Nicole', detail: 'American, soft and close' },
    { id: 'bf_emma', sid: 21, label: 'Emma', detail: 'British, clear' },
    { id: 'bf_isabella', sid: 22, label: 'Isabella', detail: 'British, polished' },
    { id: 'am_michael', sid: 16, label: 'Michael', detail: 'American, steady' },
    { id: 'am_fenrir', sid: 14, label: 'Fenrir', detail: 'American, deep' },
    { id: 'bm_george', sid: 26, label: 'George', detail: 'British, calm' },
    { id: 'bm_fable', sid: 25, label: 'Fable', detail: 'British, storyteller' },
  ],
  hi: [
    { id: 'hf_alpha', sid: 31, label: 'Alpha', detail: 'Hindi, female' },
    { id: 'hf_beta', sid: 32, label: 'Beta', detail: 'Hindi, female, softer' },
    { id: 'hm_omega', sid: 33, label: 'Omega', detail: 'Hindi, male' },
    { id: 'hm_psi', sid: 34, label: 'Psi', detail: 'Hindi, male, lower' },
  ],
};

/**
 * Supertonic's ten voices, by speaker id. Its own names (F1–F5, M1–M5) say
 * nothing about the voice, so each is described by what was measured.
 */
export const SUPERTONIC_VOICES: Array<VoiceChoice & { sid: number }> = [
  { id: 'F1', sid: 0, label: 'F1', detail: 'Female, mid' },
  { id: 'F2', sid: 1, label: 'F2', detail: 'Female, bright' },
  { id: 'F3', sid: 2, label: 'F3', detail: 'Female, warm' },
  { id: 'F4', sid: 3, label: 'F4', detail: 'Female, higher' },
  { id: 'F5', sid: 4, label: 'F5', detail: 'Female, low' },
  { id: 'M1', sid: 5, label: 'M1', detail: 'Male, lightest' },
  { id: 'M2', sid: 6, label: 'M2', detail: 'Male, deep' },
  { id: 'M3', sid: 7, label: 'M3', detail: 'Male, mid' },
  { id: 'M4', sid: 8, label: 'M4', detail: 'Male, light' },
  { id: 'M5', sid: 9, label: 'M5', detail: 'Male, deepest' },
];

/** Supertonic's flow-matching steps: 4 is clean and still ~7× faster than Kokoro; 2 clips. */
const SUPERTONIC_STEPS = 4;

export const PIPER_VOICES: Record<'en' | 'hi', VoiceChoice[]> = {
  en: NOVA_VOICES.map((voice) => ({ id: voice.id, label: voice.label, detail: voice.description })),
  hi: [
    { id: 'hi_IN-pratham-medium', label: 'Pratham', detail: 'Hindi, male — the lab’s' },
    { id: 'hi_IN-priyamvada-medium', label: 'Priyamvada', detail: 'Hindi, female' },
    { id: 'hi_IN-rohan-medium', label: 'Rohan', detail: 'Hindi, male' },
  ],
};

export type SpeechEngine = 'piper' | 'supertonic' | 'kokoro';

/** The engines in the order Settings offers them, and what each is for. */
export const SPEECH_ENGINES: Array<{ id: SpeechEngine; label: string; tag: string; detail: string }> = [
  { id: 'piper', label: 'Piper', tag: 'Fastest', detail: 'Small and quick to load. Clear, a little flat.' },
  { id: 'supertonic', label: 'Supertonic', tag: 'Natural & quick', detail: 'As fast as Piper with a far more natural voice. English and Hindi in one model.' },
  { id: 'kokoro', label: 'Kokoro', tag: 'Most human', detail: 'The most human voice. Needs a fast phone to keep up.' },
];

/** Kokoro comes out at about half Piper's loudness (RMS 0.07 against 0.14, measured). */
const KOKORO_GAIN = 1.8;

/** The files a choice of voices needs, deduplicated: both Kokoro (or Supertonic) languages are one file. */
export function modelsFor(engine: SpeechEngine, voices: { en: string; hi: string }, build: KokoroBuild = 'compact'): ModelFile[] {
  if (engine === 'kokoro') return [build === 'fast' ? KOKORO_FAST_MODEL : KOKORO_MODEL];
  if (engine === 'supertonic') return [SUPERTONIC_MODEL];
  return [piperModel(voices.en), piperModel(voices.hi)].filter((file): file is ModelFile => file !== null);
}

/** What the native speaker is told for each language, given where models live. */
export function speechSpecs(
  engine: SpeechEngine,
  voices: { en: string; hi: string },
  root: string,
  build: KokoroBuild = 'compact',
): Record<'en' | 'hi', SpeechEngineSpec> | null {
  if (engine === 'kokoro') {
    const file = build === 'fast' ? KOKORO_FAST_MODEL : KOKORO_MODEL;
    const model = build === 'fast' ? 'model.onnx' : 'model.int8.onnx';
    const dir = `${root}/${file.id}`;
    const en = KOKORO_VOICES.en.find((voice) => voice.id === voices.en) ?? KOKORO_VOICES.en[0]!;
    const hi = KOKORO_VOICES.hi.find((voice) => voice.id === voices.hi) ?? KOKORO_VOICES.hi[0]!;
    return {
      en: { kind: 'kokoro', dir, model, lexicon: 'lexicon-us-en.txt', lang: 'en-us', sid: en.sid, gain: KOKORO_GAIN },
      hi: { kind: 'kokoro', dir, model, lexicon: '', lang: 'hi', sid: hi.sid, gain: KOKORO_GAIN },
    };
  }
  if (engine === 'supertonic') {
    // One model speaks both: the language travels with each sentence.
    const dir = `${root}/${SUPERTONIC_MODEL.id}`;
    const voice = (id: string) => (SUPERTONIC_VOICES.find((entry) => entry.id === id) ?? SUPERTONIC_VOICES[0]!).sid;
    // No gain: its loudness varies run to run, so the phone levels each sentence itself (`Speaker.gainFor`).
    const base = { kind: 'supertonic' as const, dir, model: '', steps: SUPERTONIC_STEPS };
    return {
      en: { ...base, lang: 'en', sid: voice(voices.en) },
      hi: { ...base, lang: 'hi', sid: voice(voices.hi) },
    };
  }
  const en = piperModel(voices.en);
  const hi = piperModel(voices.hi);
  if (!en || !hi) return null;
  return {
    en: { kind: 'piper', dir: `${root}/${en.id}`, model: `${voices.en}.onnx` },
    hi: { kind: 'piper', dir: `${root}/${hi.id}`, model: `${voices.hi}.onnx` },
  };
}

/** The voices a phone starts on for each engine. */
export const DEFAULT_VOICES: Record<SpeechEngine, { en: string; hi: string }> = {
  kokoro: { en: 'af_heart', hi: 'hf_alpha' },
  supertonic: { en: 'F1', hi: 'F1' },
  piper: { en: 'en_GB-alan-medium', hi: 'hi_IN-pratham-medium' },
};

/**
 * Both engines make a sentence whole before any of it plays, so a long first
 * sentence is a long silence. The opening clause is spoken on its own — at a
 * comma, far enough in to be a phrase — so her first words start sooner; the
 * rest is made while that plays. Later sentences need nothing: each is made
 * while the one before it plays.
 */
export function splitOpening(sentence: string): string[] {
  if (sentence.length <= 40) return [sentence];
  const comma = sentence.slice(12, 80).search(/[,;:—]\s/);
  if (comma < 0) return [sentence];
  const at = 12 + comma + 1;
  return [sentence.slice(0, at).trim(), sentence.slice(at).trim()].filter(Boolean);
}

/** A speed test's verdict: under this real-time factor an engine keeps up on this phone, with room. */
export const KEEPS_UP_RTF = 0.9;
