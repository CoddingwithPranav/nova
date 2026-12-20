/**
 * Nova's voice in the browser — what each model is, where it comes from, and
 * which ones this machine should run.
 *
 * The phone speaks and hears for itself (ADR 0040); this is the same idea for
 * the dashboard. Everything runs in the operator's browser on sherpa-onnx's
 * WebAssembly build, on the CPU: most laptops have integrated graphics, where
 * WebGPU is missing (Firefox on Linux) or flaky (Intel and AMD drivers), so a
 * plan that needs a GPU is a plan that fails on the machines that matter.
 *
 * **Every file comes from Hugging Face, pinned by commit and SHA-256.** It is
 * the one mirror of sherpa-onnx's models that answers a browser — GitHub's
 * release downloads send no `Access-Control-Allow-Origin`, so the phone's
 * URLs cannot be fetched from a page (checked 2026-10-31). The lab's server
 * is never involved: no proxy, no cache, no container.
 *
 * **Nothing larger than a few hundred MB.** The WASM heap is capped at 2 GB
 * (the prebuilt binary's own limit), and loading a model holds it in the
 * in-memory file system, the read buffer and onnxruntime at once — so
 * parakeet's 652 MB encoder (and Bark Clean, which is the same network) does
 * not fit.
 *
 * **Hearing is a streaming zipformer, as on the phone.** Moonshine v2 is the
 * better recogniser on paper, but sherpa-onnx ships it to the browser only in
 * its VAD + offline build, which is threaded: its memory is a
 * SharedArrayBuffer, and that refuses to start in a page that is not
 * cross-origin isolated (measured in Chromium, 2026-10-31). The streaming
 * build is not threaded, and it gives words as they are said.
 *
 * **Speaking is Piper unless this machine measures fast enough for
 * Supertonic.** Single-threaded WASM, Supertonic 3 made speech at 0.84× real
 * time at 3 steps on a 16-core laptop (1.04× at 4) — barely keeping up, with
 * a wait of most of a sentence before the first word. Piper made it at
 * ~0.2× in the same browser, English and Hindi, first audio in about a
 * second. So Piper is the voice that works on any laptop, and Supertonic is
 * what a fast one is upgraded to (measured 2026-10-31, headless Chromium).
 *
 * Declared in `shared` rather than the dashboard because the dashboard has
 * nowhere to put a test, and the plan is the part worth testing.
 */

const HF = 'https://huggingface.co';

export type WebVoiceRole = 'hear' | 'speak';

export type WebSpeaker = 'piper' | 'supertonic';

export interface WebVoiceFile {
  name: string;
  bytes: number;
  sha256: string;
}

export interface WebVoiceModel {
  id: string;
  role: WebVoiceRole;
  label: string;
  detail: string;
  /** For a voice: which engine runs it. */
  speaker?: WebSpeaker;
  /** For a Piper voice: the language it speaks and espeak-ng's name for it. */
  language?: 'en' | 'hi';
  espeak?: string;
  /** `owner/name` on Hugging Face. */
  repo: string;
  /** The commit every file is read at, so a re-upload never changes what is run. */
  revision: string;
  files: readonly WebVoiceFile[];
}

/** Where one file of a model is fetched from. */
export function webVoiceFileUrl(model: WebVoiceModel, file: WebVoiceFile): string {
  return `${HF}/${model.repo}/resolve/${model.revision}/${file.name}`;
}

/** The download a model costs, in bytes. */
export function webVoiceModelBytes(model: WebVoiceModel): number {
  return model.files.reduce((sum, file) => sum + file.bytes, 0);
}

export const WEB_VOICE_MODELS = [
  {
    id: 'zipformer-kroko-en',
    role: 'hear',
    label: 'Zipformer (Kroko)',
    detail: 'English, with punctuation, word by word as you speak — the phone’s own ears.',
    repo: 'csukuangfj/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06',
    revision: '572aaf4e2e0c603c3fc2a574d096e755a178faa1',
    files: [
      { name: 'encoder.onnx', bytes: 70_092_599, sha256: 'd4881c57449d581e0770fd53fa66c2fdc6cd167d92ece7c715e603defc96d9d4' },
      { name: 'decoder.onnx', bytes: 617_488, sha256: '455ba38466fce8d5a57e7db68a323b684079ca4d9e1dd93a740d9b2429aae3b1' },
      { name: 'joiner.onnx', bytes: 336_817, sha256: 'd406f616736350e2a7df3e39398b78eb2fc1a2ca6973a19d3853fa3227e25b52' },
      { name: 'tokens.txt', bytes: 6_310, sha256: '396dbeb5f4858875690716084f54e90d339679d0ba3e6b5b584f3d7589254d2d' },
    ],
  },
  {
    id: 'zipformer-20m-en',
    role: 'hear',
    label: 'Zipformer 20M',
    detail: 'English, smallest and lightest. No punctuation, and less accurate — for a slow machine.',
    repo: 'csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17',
    revision: 'd42f2d9f7ca24806fb667456a18a9f1b60f70d16',
    files: [
      { name: 'encoder-epoch-99-avg-1.int8.onnx', bytes: 42_845_182, sha256: '3810755ce7c3ab26b42a8bcf39d191308fa27fb0f53358823ba46141d03b7eb3' },
      { name: 'decoder-epoch-99-avg-1.int8.onnx', bytes: 539_499, sha256: '21e2a2acd961b3ac72f55be2f10f1a285e1b0b0ba010d7c0b6eab141411b163c' },
      { name: 'joiner-epoch-99-avg-1.int8.onnx', bytes: 259_572, sha256: 'e085d73b593cf9b0707f370dbd656d58327d3fe36d80d849202ef81df02cb01e' },
      { name: 'tokens.txt', bytes: 5_048, sha256: '49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb' },
    ],
  },
  {
    id: 'supertonic-3',
    role: 'speak',
    speaker: 'supertonic',
    label: 'Supertonic 3',
    detail: 'A natural voice in English and Hindi, from one model. The phone’s “Natural & quick”.',
    repo: 'csukuangfj2/sherpa-onnx-supertonic-3-tts-int8-2026-05-11',
    revision: 'cca5a0e6c96e1d2c720986bf7e75fcc81dee3ae4',
    files: [
      { name: 'duration_predictor.int8.onnx', bytes: 3_700_147, sha256: 'c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db' },
      { name: 'text_encoder.int8.onnx', bytes: 36_416_150, sha256: 'c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff' },
      { name: 'vector_estimator.int8.onnx', bytes: 78_400_833, sha256: '20cd86fa5c6effedfda0e7cffe5b0569ca401c440a0c3a1d72bf39286c0db3fd' },
      { name: 'vocoder.int8.onnx', bytes: 25_991_073, sha256: 'e923d60f53f95eb1ce235f1dc33ec56d9c057823c96fa6f8acf98f32b0da6152' },
      { name: 'tts.json', bytes: 8_253, sha256: '42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09' },
      { name: 'unicode_indexer.bin', bytes: 262_144, sha256: '8402ca48e5189a8950138580b0fff64db6f072f24ac07cd54ba8b2fbb9883b30' },
      { name: 'voice.bin', bytes: 517_168, sha256: '67d5209b0ee8ce6c74105ffbe12fe6a7628aea3b4ba2fcb308a4a67938a93ce8' },
    ],
  },
] as const satisfies readonly WebVoiceModel[];

export type WebHearingModelId = Extract<(typeof WEB_VOICE_MODELS)[number], { role: 'hear' }>['id'];

export const WEB_SUPERTONIC_MODEL_ID = 'supertonic-3';

/**
 * The Piper voices: the server's ten English ones (`NOVA_VOICES`) and the
 * phone's three Hindi ones, as sherpa-onnx's own Hugging Face mirrors carry
 * them — full precision (~63 MB, ~115 MB for `high`), since the int8 copies
 * the phone downloads exist only as GitHub release archives.
 */
const PIPER_PINS: ReadonlyArray<readonly [voice: string, revision: string, modelBytes: number, modelSha: string, tokensBytes: number, tokensSha: string]> = [
  ['en_GB-alan-medium', 'a449faf03a5e8e2eed012793ce95441d0738b605', 63201430, 'd907c48857000940104a9ad3248a94617df917d1a525c9495490fdbf87fd54b2', 921, '87c8ef66eae5473ed0cc0366b3964c736ca6c5f676c979522ea31234e47430b9'],
  ['en_GB-northern_english_male-medium', '1d9a616e1cdeb91d8bc0b921a8b31296e2c9ff75', 63201430, 'd23e7891af7062eb188283dba94866e25ffd5b01a0d9fb9a23c71a39b75b2308', 907, '2619c1a9de1bcf928162f40c583caf39368cfd6b2340c7bcad51dc634411ec36'],
  ['en_US-ryan-high', '8454dfc37b2e296399b4429eef62f9c74230309c', 120786923, '4343c10fd88301574d2012b3d006fa5fc8fdf18d04ca9564ef399eed180d8788', 763, '42d1a69ed2b91a51928a711aa228ed9f3dc021c6d359a3e9c4f37eb1d20f80bd'],
  ['en_US-joe-medium', 'cda0697165d154bb152754dcdf4ea4ad13650e37', 63201425, 'c9dc0dd883bd662937e8986af97efb25636c557469bde904dc4fcc9344cd2918', 899, 'da19d3f9a439574f66c072baafced1d1c79f42d8c5981619ea9274a7ab0dbba5'],
  ['en_US-hfc_male-medium', 'fa0e01a13f2076da2ddaa7fbce30d64f319b4d25', 63201425, '2dba095f50970dddc4f6da704b25a9767f334011b369df2ef496690ab71ea23c', 954, '620e1aecf1a68fea3ba5850d137b0138fa2037c9b372dad13b95a2a215d0849a'],
  ['en_US-norman-medium', '96632d35050997005e69857cbdf5352ed329bb45', 63531507, 'fa06b6b8b280e176b17f8424e05ca12d0223eeac9a31c87230937fe7120fbe2a', 940, 'ef3a7e4a8d1af0c9d4dc45aaae1a6242ebe24a7ed6f3d025a49eb29682784c6d'],
  ['en_US-lessac-high', 'a3cffbe82b4df3b9edefa73189f4443ed638d9a1', 113895332, '1315b0b3746e9ff52f8ccc88d3d9eaa6c289001fc58951ed88c0fb3a0befe635', 921, '87c8ef66eae5473ed0cc0366b3964c736ca6c5f676c979522ea31234e47430b9'],
  ['en_GB-cori-high', '37f6efb503f5dc22de01bad04c9a118a99111096', 114219480, '006bb4db48e066f7f1be91d218db3b76617a707196271694ca6455d7bbd13842', 940, 'ef3a7e4a8d1af0c9d4dc45aaae1a6242ebe24a7ed6f3d025a49eb29682784c6d'],
  ['en_GB-jenny_dioco-medium', '00bac9d2e32e93b1e60237d26b85971bba95092d', 63201430, 'bd5207a2752d8766a8b771437776fd7575031a9f9876eaf13b8db778b150993a', 921, '87c8ef66eae5473ed0cc0366b3964c736ca6c5f676c979522ea31234e47430b9'],
  ['en_US-amy-medium', '79936839cc9409b1a752a45c629fe21639e1c1b2', 63201425, 'fbaa8e36d8f26fe6f3ebb65cab461e629d8b37a5b7c5fb78fb64317db73e1c25', 921, '87c8ef66eae5473ed0cc0366b3964c736ca6c5f676c979522ea31234e47430b9'],
  ['hi_IN-pratham-medium', '94517289ea9291e9a76ace527d8c34d6b170aa97', 63145178, '1d77908e8ab724c813c5cefaa48feadc9f2670ec5d145f83bade981c428740a0', 940, 'ef3a7e4a8d1af0c9d4dc45aaae1a6242ebe24a7ed6f3d025a49eb29682784c6d'],
  ['hi_IN-priyamvada-medium', 'ec05e05b3eae80817ea62258d13f4d42e46cd1c2', 63145178, '8871f3e07adb6ca490f8dbcd3956a8647c53c35b5d0a1c2a8d097b3bf721a31b', 940, 'ef3a7e4a8d1af0c9d4dc45aaae1a6242ebe24a7ed6f3d025a49eb29682784c6d'],
  ['hi_IN-rohan-medium', 'fe149a55f4949f711d42bfca3e214d5c6c8d797b', 62946428, '353d2a20bdb6dd03b74e1aff82b7a10a1646f677f8474c6c81fd606705536224', 968, 'e8a50ae0c75612d18cfcf3f90800dca79f961e3ed97f9574f3535194469187fd'],
];

/** How each Piper voice is offered: the server's labels for English, the phone's for Hindi. */
const PIPER_LABELS: Record<string, { label: string; detail: string }> = {
  'en_GB-alan-medium': { label: 'Alan', detail: 'British, calm and measured' },
  'en_GB-northern_english_male-medium': { label: 'Northern', detail: 'British, warm northern English' },
  'en_US-ryan-high': { label: 'Ryan', detail: 'American, crisp and clear' },
  'en_US-joe-medium': { label: 'Joe', detail: 'American, relaxed' },
  'en_US-hfc_male-medium': { label: 'Hayden', detail: 'American, deep' },
  'en_US-norman-medium': { label: 'Norman', detail: 'American, mature' },
  'en_US-lessac-high': { label: 'Lessac', detail: 'American, bright and precise' },
  'en_GB-cori-high': { label: 'Cori', detail: 'British, polished' },
  'en_GB-jenny_dioco-medium': { label: 'Jenny', detail: 'British, friendly' },
  'en_US-amy-medium': { label: 'Amy', detail: 'American, conversational' },
  'hi_IN-pratham-medium': { label: 'Pratham', detail: 'Hindi, male' },
  'hi_IN-priyamvada-medium': { label: 'Priyamvada', detail: 'Hindi, female' },
  'hi_IN-rohan-medium': { label: 'Rohan', detail: 'Hindi, male' },
};

export const WEB_PIPER_VOICES: readonly WebVoiceModel[] = PIPER_PINS.map(([voice, revision, modelBytes, modelSha, tokensBytes, tokensSha]) => {
  const hindi = voice.startsWith('hi_');
  return {
    id: `piper-${voice}`,
    role: 'speak',
    speaker: 'piper',
    language: hindi ? 'hi' : 'en',
    // espeak-ng's own names in this build: `en` is British (there is no `en-gb`).
    espeak: hindi ? 'hi' : voice.startsWith('en_GB') ? 'en' : 'en-us',
    label: PIPER_LABELS[voice]?.label ?? voice,
    detail: PIPER_LABELS[voice]?.detail ?? '',
    repo: `csukuangfj/vits-piper-${voice}`,
    revision,
    files: [
      { name: `${voice}.onnx`, bytes: modelBytes, sha256: modelSha },
      { name: 'tokens.txt', bytes: tokensBytes, sha256: tokensSha },
    ],
  };
});

/** The voices a fresh browser starts on: the server's default and the phone's. */
export const WEB_DEFAULT_PIPER = { en: 'piper-en_GB-alan-medium', hi: 'piper-hi_IN-pratham-medium' } as const;

const ALL_MODELS: readonly WebVoiceModel[] = [...(WEB_VOICE_MODELS as readonly WebVoiceModel[]), ...WEB_PIPER_VOICES];

export function webVoiceModel(id: string): WebVoiceModel | null {
  return ALL_MODELS.find((model) => model.id === id) ?? null;
}

/** Every model this browser might download, for the storage listing. */
export function allWebVoiceModels(): readonly WebVoiceModel[] {
  return ALL_MODELS;
}

/**
 * Supertonic's ten voices, by speaker id — the same list, and the same labels,
 * as the phone's (`SUPERTONIC_VOICES` in `apps/mobile`), so a voice picked on
 * one sounds the same on the other.
 */
export const WEB_SPEAKING_VOICES = [
  { sid: 0, label: 'F1', detail: 'Female, mid' },
  { sid: 1, label: 'F2', detail: 'Female, bright' },
  { sid: 2, label: 'F3', detail: 'Female, warm' },
  { sid: 3, label: 'F4', detail: 'Female, higher' },
  { sid: 4, label: 'F5', detail: 'Female, low' },
  { sid: 5, label: 'M1', detail: 'Male, lightest' },
  { sid: 6, label: 'M2', detail: 'Male, deep' },
  { sid: 7, label: 'M3', detail: 'Male, mid' },
  { sid: 8, label: 'M4', detail: 'Male, light' },
  { sid: 9, label: 'M5', detail: 'Male, deepest' },
] as const;

/**
 * Supertonic's flow-matching steps. 4 is what the phone uses — clean, and
 * still several times faster than speech; 3 is ~20% faster and nearly as
 * clean; 2 clips (measured on the phone, 2026-10-05), so it is never offered.
 */
export const WEB_SPEAKING_STEPS = [3, 4, 6] as const;
export type WebSpeakingSteps = (typeof WEB_SPEAKING_STEPS)[number];

/** What the browser reports about the machine before anything is measured. */
export interface WebVoiceCapacity {
  /** `navigator.hardwareConcurrency` — logical cores. */
  cores: number;
  /** `navigator.deviceMemory` in GB — Chromium only, and capped at 8; null elsewhere. */
  memoryGb: number | null;
}

export type WebVoiceTier = 'light' | 'standard' | 'full';

export interface WebVoicePlan {
  tier: WebVoiceTier;
  hearing: WebHearingModelId;
  speaker: WebSpeaker;
  /** Supertonic's steps; ignored for Piper. */
  steps: WebSpeakingSteps;
}

/**
 * The first guess, from what the browser says about the machine.
 *
 * Deliberately cautious: it only decides what to download first. The
 * measurement after loading (`adjustPlan`) is what the plan is held to,
 * because core counts lie — a four-core desktop chip outruns an eight-core
 * one in power-saving mode.
 */
export function planWebVoice(capacity: WebVoiceCapacity): WebVoicePlan {
  const cores = Number.isFinite(capacity.cores) && capacity.cores > 0 ? capacity.cores : 2;
  const memory = capacity.memoryGb;
  if (cores <= 4 || (memory !== null && memory < 4)) {
    return { tier: 'light', hearing: 'zipformer-kroko-en', speaker: 'piper', steps: 3 };
  }
  // Only a machine reported as strong is worth Supertonic's download to try;
  // the measurement still decides whether it keeps it.
  if (cores >= 8 && (memory === null || memory >= 8)) {
    return { tier: 'full', hearing: 'zipformer-kroko-en', speaker: 'supertonic', steps: 4 };
  }
  return { tier: 'standard', hearing: 'zipformer-kroko-en', speaker: 'piper', steps: 3 };
}

/**
 * Seconds of work per second of audio, as measured in this browser.
 * Below 1 is faster than real time.
 */
export interface WebVoiceMeasurement {
  /** Synthesis time over the length of what was synthesised. */
  speakRtf: number;
  /** Recognition time over the length of what was heard. */
  hearRtf: number;
}

/**
 * The most speech may cost to make. A sentence takes this long to make per
 * second of it, so the next one is always ready before the last one ends —
 * with room left for a busy tab.
 */
export const SPEAK_RTF_LIMIT = 0.6;

/**
 * The most hearing may cost. Streaming, it must keep up with the microphone
 * with room for the tab's own work.
 */
export const HEAR_RTF_LIMIT = 0.5;

/**
 * The plan, held to what was measured.
 *
 * Steps go down to the most the measurement allows, never below 3 (2 clips);
 * hearing falls to the 20M model when Kroko cannot keep up — a streaming
 * recogniser that falls behind the microphone is one that never ends an
 * utterance. A measurement with room to spare moves
 * nothing *up* — the guess already chose the best the machine was reported
 * to handle, and climbing after one fast run is how a plan ends up oscillating.
 */
export function adjustPlan(plan: WebVoicePlan, measured: WebVoiceMeasurement): WebVoicePlan {
  let { steps, hearing, speaker, tier } = plan;
  if (speaker === 'supertonic' && measured.speakRtf > SPEAK_RTF_LIMIT) {
    // Work scales roughly with steps; keep the most steps the measurement allows.
    const perStep = measured.speakRtf / steps;
    const fits = WEB_SPEAKING_STEPS.filter((candidate) => candidate * perStep <= SPEAK_RTF_LIMIT);
    if (fits.length) steps = fits[fits.length - 1]!;
    else speaker = 'piper';
  }
  if (measured.hearRtf > HEAR_RTF_LIMIT && hearing !== 'zipformer-20m-en') {
    hearing = 'zipformer-20m-en';
  }
  const changed = steps !== plan.steps || hearing !== plan.hearing || speaker !== plan.speaker;
  if (changed) tier = speaker === 'supertonic' ? 'full' : hearing === 'zipformer-20m-en' ? 'light' : 'standard';
  return { tier, hearing, speaker, steps };
}

/** The voices a browser has chosen: Piper per language, Supertonic's speaker. */
export interface WebVoiceChoice {
  piperEn: string;
  piperHi: string;
  supertonicSid: number;
}

/**
 * The model ids a plan needs on this machine, in the order they are fetched.
 * Hindi Piper is left out: it is fetched the first time a reply has Hindi in
 * it, since most conversations never do.
 */
export function webVoiceModelsFor(plan: Pick<WebVoicePlan, 'hearing' | 'speaker'>, choice: Pick<WebVoiceChoice, 'piperEn'>): string[] {
  return [plan.hearing, plan.speaker === 'supertonic' ? WEB_SUPERTONIC_MODEL_ID : choice.piperEn];
}
