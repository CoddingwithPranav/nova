/**
 * What each model can actually be asked for.
 *
 * The three generation nodes share a parameter vocabulary, but no model
 * accepts all of it: SDXL has no `frames`, CogVideoX has no `guidanceScale`
 * under the name the image pipeline uses, and a TTS model has neither. Rather
 * than accept every field and quietly drop the ones that do not apply — which
 * makes a node look configurable in ways it is not — each model declares what
 * it supports and the node's schema hides the rest through `showWhen`.
 *
 * "Hidden" and "ignored" are different promises. A hidden field was never
 * offered; an ignored one was offered and did nothing, which is worse than not
 * offering it because the operator has no way to tell.
 */

export type ImageParam =
  'negativePrompt' | 'width' | 'height' | 'steps' | 'guidanceScale' | 'seed' | 'count';

export type VideoParam =
  'negativePrompt' | 'frames' | 'fps' | 'width' | 'height' | 'steps' | 'guidanceScale' | 'seed';

export type TtsParam = 'voice' | 'language' | 'speed' | 'pitch' | 'emotion' | 'seed';

export type MusicParam = 'guidanceScale' | 'seed';

/**
 * Where the notebook gets its weights.
 *
 * `custom` has none of its own: the operator supplies the notebook body, and
 * whatever it loads is its own business. Modelled as a third kind rather than
 * an empty repo string, so "every model names something loadable" stays a
 * property the tests can assert.
 */
export type ModelSource =
  | { kind: 'huggingface'; repo: string }
  | { kind: 'kaggle'; ref: string }
  | { kind: 'custom' };

export interface KaggleModelSpec<TParam extends string> {
  /** Stable id. Stored in saved graphs, so it never changes meaning. */
  id: string;
  label: string;
  source: ModelSource;
  supports: readonly TParam[];
  /**
   * Kaggle's accelerator name.
   *
   * `NvidiaTeslaT4` throughout. Kaggle's own docs now warn that
   * `NvidiaTeslaP100` cannot run the default image at all — its PyTorch build
   * (cu128) ships no Pascal `sm_60` kernels, so `torch.cuda.is_available()`
   * answers `True` and the first CUDA call dies with
   * `cudaErrorNoKernelImageForDevice`. Google Cloud also ends P100 support on
   * 2026-09-15. There is no reason to offer it.
   */
  accelerator: string;
  /** Rough cold-run minutes, used for the node's default timeout. */
  coldRunMinutes: number;
  /** Shown under the model dropdown. */
  notes: string;

  /**
   * How much of this entry has actually been run.
   *
   * Recorded per model rather than described in prose, because the honest
   * answer differs per model and an operator choosing one deserves to know
   * which. Two of the original generation nodes shipped having never executed
   * — their unit tests drive a mocked Kaggle client, so the Python inside them
   * was wrong in ways only a GPU could reveal.
   *
   * - `measured`   — run end to end on a real T4, timing observed.
   * - `estimated`  — the template is right, the timing is a guess.
   * - `unverified` — never run. Offered, and labelled.
   */
  verified: 'measured' | 'estimated' | 'unverified';
  /** What the model produces, so the node can say so before spending quota. */
  maxResolution?: string;
  /** Peak VRAM in GB, for the model card beside the dropdown. */
  recommendedVramGb?: number;
  /** `fp16`, `int8`, … Absent means full precision at the stated dtype. */
  quantization?: string;
  /** What it accepts besides a prompt — an init image, for i2v. */
  supportedInputs?: readonly ('text' | 'image')[];
}

/**
 * A model this lab deliberately does not offer, and why.
 *
 * Listed rather than omitted. "Where is HunyuanVideo" is a question an
 * operator will ask once and then ask again in six months, and a registry that
 * simply lacks it cannot answer. Every entry here has been checked against a
 * T4's 16 GB and against what the quantised weights actually need to execute.
 */
export interface UnsupportedModel {
  id: string;
  label: string;
  reason: string;
}

/**
 * Image models.
 *
 * SDXL is the default because it is the one text-to-image model with a
 * first-party entry in Kaggle's own model registry, which means the weights
 * can be attached to the notebook rather than pulled over the network on every
 * cold start.
 */
export const IMAGE_MODELS: readonly KaggleModelSpec<ImageParam>[] = [
  {
    id: 'sdxl-base-1.0',
    label: 'Stable Diffusion XL 1.0',
    source: { kind: 'huggingface', repo: 'stabilityai/stable-diffusion-xl-base-1.0' },
    supports: ['negativePrompt', 'width', 'height', 'steps', 'guidanceScale', 'seed', 'count'],
    accelerator: 'NvidiaTeslaT4',
    coldRunMinutes: 10,
    verified: 'estimated',
    maxResolution: '1024×1024',
    recommendedVramGb: 10,
    quantization: 'fp16',
    supportedInputs: ['text'],
    notes: '1024×1024 native. The most capable of the three on a T4.',
  },
  {
    id: 'sdxl-turbo',
    label: 'SDXL Turbo',
    source: { kind: 'huggingface', repo: 'stabilityai/sdxl-turbo' },
    // Turbo is distilled to 1-4 steps and is trained to run without classifier
    // free guidance; exposing guidanceScale would offer a control that makes
    // its output worse.
    supports: ['width', 'height', 'steps', 'seed', 'count'],
    accelerator: 'NvidiaTeslaT4',
    coldRunMinutes: 7,
    verified: 'measured',
    maxResolution: '1024×1024',
    recommendedVramGb: 8,
    quantization: 'fp16',
    supportedInputs: ['text'],
    notes: 'Fast, 1-4 steps. No negative prompt and no guidance — it is distilled without them.',
  },
  {
    id: 'stable-diffusion-2-1',
    label: 'Stable Diffusion 2.1',
    source: { kind: 'huggingface', repo: 'stabilityai/stable-diffusion-2-1' },
    supports: ['negativePrompt', 'width', 'height', 'steps', 'guidanceScale', 'seed', 'count'],
    accelerator: 'NvidiaTeslaT4',
    coldRunMinutes: 6,
    verified: 'estimated',
    maxResolution: '768×768',
    recommendedVramGb: 6,
    quantization: 'fp16',
    supportedInputs: ['text'],
    notes: '768×768 native. Lighter than SDXL, and comfortable on one T4.',
  },
];

/**
 * Video models.
 *
 * Four tiers, all of which fit one 16 GB T4 in fp16. Nothing here is bf16: a
 * T4 is Turing (sm_75) with no native bfloat16 and no flash-attention-2, which
 * rules out most of the 2026 video releases regardless of parameter count.
 * Anything that only *technically* fits — by streaming 4-bit weights across
 * PCIe for hours — is listed in `UNSUPPORTED_VIDEO_MODELS` instead of offered.
 *
 * Each model's frame count is constrained by the model itself, so the node
 * validates it at submit rather than failing forty minutes into a notebook.
 */
export const VIDEO_MODELS: readonly KaggleModelSpec<VideoParam>[] = [
  {
    id: 'wan2.1-t2v-1.3b',
    label: 'Wan 2.1 T2V 1.3B',
    source: { kind: 'huggingface', repo: 'Wan-AI/Wan2.1-T2V-1.3B-Diffusers' },
    supports: ['negativePrompt', 'frames', 'fps', 'steps', 'guidanceScale', 'seed'],
    accelerator: 'NvidiaTeslaT4',
    // Measured, not estimated: a real 81-frame run on a T4 wrote its file
    // 2264 seconds in — 38 minutes of notebook time, before Kaggle's own queue
    // is counted. The 18 that was here would have timed out every run.
    coldRunMinutes: 40,
    verified: 'measured',
    maxResolution: '832×480',
    recommendedVramGb: 8,
    quantization: 'fp16',
    supportedInputs: ['text'],
    notes: '480×832, 16 fps. ~8 GB of VRAM — the best quality per minute on a T4. Budget 40+ min.',
  },
  {
    id: 'cogvideox-2b',
    label: 'CogVideoX-2B',
    source: { kind: 'huggingface', repo: 'THUDM/CogVideoX-2b' },
    supports: ['negativePrompt', 'frames', 'fps', 'steps', 'guidanceScale', 'seed'],
    accelerator: 'NvidiaTeslaT4',
    coldRunMinutes: 35,
    verified: 'estimated',
    maxResolution: '720×480',
    recommendedVramGb: 12,
    quantization: 'fp16',
    supportedInputs: ['text'],
    // Resolution is fixed at 720×480 by the model, so width/height are not
    // offered — a node that let you type 1024 would only be lying.
    notes: 'Fixed 720×480. 49 frames at 8 fps is roughly 6 seconds. Slow: budget 35+ minutes.',
  },
  {
    id: 'animatediff-lightning',
    label: 'AnimateDiff Lightning',
    source: { kind: 'huggingface', repo: 'ByteDance/AnimateDiff-Lightning' },
    // Distilled to 4 steps and trained without classifier-free guidance, so
    // guidanceScale and negativePrompt are not offered — the same argument as
    // SDXL Turbo above.
    supports: ['frames', 'fps', 'steps', 'seed'],
    accelerator: 'NvidiaTeslaT4',
    coldRunMinutes: 6,
    verified: 'measured',
    maxResolution: '512×512',
    recommendedVramGb: 6,
    quantization: 'fp16',
    supportedInputs: ['text'],
    notes: '512×512, 16 frames, 4 steps. A minute or two per clip — the one to test with.',
  },
  {
    id: 'ltx-video',
    label: 'LTX-Video',
    source: { kind: 'huggingface', repo: 'Lightricks/LTX-Video' },
    supports: ['negativePrompt', 'frames', 'fps', 'steps', 'guidanceScale', 'seed'],
    accelerator: 'NvidiaTeslaT4',
    // Measured: a real 25-frame, 20-step run on a Kaggle T4 wrote its file
    // 411 seconds in — 768×512, 24 fps, H.264 — with the float16 this template
    // pins. Worth recording, because diffusers recommends bfloat16 for the
    // transformer and Turing has none; that substitution was the open question
    // and it works. Twenty minutes is the budget for a full 121-frame clip.
    coldRunMinutes: 20,
    verified: 'measured',
    maxResolution: '768×512',
    recommendedVramGb: 12,
    quantization: 'fp16',
    supportedInputs: ['text'],
    notes:
      '768×512, 24 fps, up to 161 frames — the longest clip on this list, and the ' +
      'fastest of the quality models. A 25-frame test took 7 minutes end to end.',
  },
  {
    id: 'custom',
    label: 'Custom Kaggle notebook',
    // No weights of its own: the operator supplies the Python.
    source: { kind: 'custom' },
    supports: ['seed'],
    accelerator: 'NvidiaTeslaT4',
    coldRunMinutes: 30,
    verified: 'unverified',
    supportedInputs: ['text'],
    notes:
      'Your own notebook body, run on your own Kaggle GPU. The prompt and any extra ' +
      'parameters arrive as PARAMS; write a video file and the node stores it.',
  },
];

/**
 * Video models this lab deliberately does not offer.
 *
 * Every one of them appears in Kaggle notebooks and on model cards, so leaving
 * them out silently invites the question repeatedly. Each fails for the same
 * underlying reason — a T4 is 16 GB and Turing — and each fails *late*, after
 * several gigabytes of weights have already downloaded, which is the most
 * expensive way to discover it.
 */
export const UNSUPPORTED_VIDEO_MODELS: readonly UnsupportedModel[] = [
  {
    id: 'wan2.1-i2v-14b',
    label: 'Wan 2.1 I2V 14B',
    reason:
      'Wan 2.1 ships image-to-video only at 14B — roughly 28 GB in fp16 against a T4’s 16 GB. ' +
      'The GGUF quantisations that would fit are ComfyUI-format and cannot be executed by diffusers.',
  },
  {
    id: 'wan2.2-ti2v-5b',
    label: 'Wan 2.2 TI2V 5B',
    reason:
      'Its own model card states a 24 GB minimum (a 4090). Five billion parameters sounds ' +
      'like it should fit; the 121-frame 720p latent is what does not.',
  },
  {
    id: 'minimax-h3',
    label: 'MiniMax H3',
    reason:
      'A 33B omni-modal model, and it was offered here for a while through ' +
      '`DiffSynth-Studio/MiniMax-H3-NF4` — the one build a T4 can execute, NF4 needing ' +
      'compute capability 7.5. It is withdrawn on cost, not on capability: ~28 GB of ' +
      'weights that do not fit in `/kaggle/working`, four models resident on a 16 GB card, ' +
      'and 4-bit weights streaming across PCIe on every step, for output below the full ' +
      'build’s. Its licence also excludes the US, UK, EU and South Korea.',
  },
  {
    id: 'hunyuanvideo',
    label: 'HunyuanVideo',
    reason:
      '13B, and its card recommends 60 GB+ for the full quality path. There is no ' +
      'configuration of it that produces good output inside 16 GB.',
  },
];

/**
 * The clip shape each video model will actually accept.
 *
 * Two jobs, kept together because they answer the same question. A latent video
 * model compresses time by a fixed factor, so `num_frames` has to land on that
 * lattice — passing 20 to CogVideoX does not produce a shorter clip, it raises
 * deep inside the pipeline after twenty minutes of loading. And the *right*
 * number differs per model, so the node cannot carry one Zod `.default()`: a
 * default on a capability-gated field is applied whether or not the operator
 * touched it, which is exactly how the guidance-scale gate broke Turbo.
 * Defaults are resolved here, in `execute`, once the model is known.
 */
export interface VideoShape {
  /** Legal when `(frames - 1) % stride === 0`, or `frames === exact`. */
  stride: number;
  exact?: number;
  minFrames: number;
  maxFrames: number;
  frames: number;
  fps: number;
  steps: number;
  guidanceScale: number;
}

export const VIDEO_SHAPES: Readonly<Record<string, VideoShape>> = {
  'wan2.1-t2v-1.3b': {
    stride: 4,
    minFrames: 17,
    maxFrames: 81,
    frames: 81,
    fps: 16,
    steps: 30,
    guidanceScale: 5,
  },
  'cogvideox-2b': {
    stride: 8,
    minFrames: 9,
    maxFrames: 49,
    frames: 49,
    fps: 8,
    steps: 50,
    guidanceScale: 6,
  },
  'ltx-video': {
    // "divisible by 8, plus 1" — the Video-VAE's temporal compression.
    stride: 8,
    minFrames: 25,
    maxFrames: 161,
    frames: 121,
    fps: 24,
    steps: 40,
    guidanceScale: 3,
  },
  custom: {
    // A custom notebook owns its own shape; these are only what the node
    // passes through as PARAMS when the operator does not say otherwise.
    stride: 1,
    minFrames: 1,
    maxFrames: 1000,
    frames: 49,
    fps: 24,
    steps: 30,
    guidanceScale: 5,
  },
  'animatediff-lightning': {
    // The motion adapter is trained at a single clip length.
    stride: 1,
    exact: 16,
    minFrames: 16,
    maxFrames: 16,
    frames: 16,
    fps: 8,
    steps: 4,
    // Distilled without classifier-free guidance; the template pins 1.0 and
    // the node does not offer the field.
    guidanceScale: 1,
  },
};

/** The legal frame count nearest to one that is not, for an error message. */
export function nearestLegalFrames(shape: VideoShape, frames: number): number {
  if (shape.exact !== undefined) return shape.exact;
  const clamped = Math.min(Math.max(frames, shape.minFrames), shape.maxFrames);
  return 1 + Math.round((clamped - 1) / shape.stride) * shape.stride;
}

export function framesAreLegal(shape: VideoShape, frames: number): boolean {
  if (frames < shape.minFrames || frames > shape.maxFrames) return false;
  if (shape.exact !== undefined) return frames === shape.exact;
  return (frames - 1) % shape.stride === 0;
}

/**
 * Music models.
 *
 * One entry, and that is the honest state of the art on this hardware. The
 * obvious second candidate — MiniMax Music 3, which writes a whole song with
 * vocals from lyrics in one call — asks for 24 GB against a T4's 16 and
 * specifies a bfloat16 Turing does not have. Its documented 8 GB path streams
 * the language model layer by layer, which is slow in the way that makes a
 * long track impractical rather than impossible. It was offered, never
 * completed a run, and is not worth the quota.
 */
export const MUSIC_MODELS: readonly KaggleModelSpec<MusicParam>[] = [
  {
    id: 'musicgen-stereo-medium',
    label: 'MusicGen Stereo Medium',
    source: { kind: 'huggingface', repo: 'facebook/musicgen-stereo-medium' },
    // Instrumental only, and it takes no lyrics — MusicGen conditions on a
    // text description of the music, not on words to sing.
    supports: ['guidanceScale', 'seed'],
    accelerator: 'NvidiaTeslaT4',
    // Measured: 40 seconds of audio — two 20-second segments, crossfaded and
    // trimmed to target — took 328 s end to end on a Kaggle T4, and came back
    // 32 kHz stereo at a -14.5 dB mean. Two things had to be fixed to get
    // there, both recorded beside the code that fixes them: `sentencepiece`
    // for the T5 tokenizer, and float32 rather than float16.
    coldRunMinutes: 25,
    verified: 'measured',
    recommendedVramGb: 8,
    // fp32, not fp16: the T5 → decoder → Encodec chain mixes dtypes and the
    // codec fails on a half-precision bias. At 1.5B the full-precision weights
    // are ~6 GB, so there is nothing to gain by being clever.
    quantization: 'fp32',
    supportedInputs: ['text'],
    notes:
      '1.5B, 32 kHz stereo. Comfortable on a T4, and it can continue from its own ' +
      'output — which is what keeps stitched segments in the same key and tempo.',
  },
];

/**
 * Speech models.
 *
 * Kokoro is the default because it is the only one of the three that is
 * unconditionally safe here: 82M parameters, fp32 on a T4 without noticing,
 * a documented `speed` argument, and no dependency on a dtype the hardware
 * lacks. The other two are better voices with more that can go wrong.
 *
 * `supports` differs sharply across these three, which is the point — the
 * previous catalogue claimed all five controls for every model and none of
 * them were reaching the model at all.
 */
export const TTS_MODELS: readonly KaggleModelSpec<TtsParam>[] = [
  {
    id: 'kokoro-82m',
    label: 'Kokoro 82M',
    source: { kind: 'huggingface', repo: 'hexgrad/Kokoro-82M' },
    // No emotion: Kokoro selects a voice, it does not take a style
    // description. No seed either — its inference is deterministic.
    supports: ['voice', 'language', 'speed'],
    accelerator: 'NvidiaTeslaT4',
    coldRunMinutes: 5,
    verified: 'measured',
    recommendedVramGb: 2,
    quantization: 'fp16',
    supportedInputs: ['text'],
    notes: '24 kHz, 54 preset voices (af_heart, am_michael…). Fast and reliable.',
  },
  {
    id: 'chatterbox',
    label: 'Chatterbox',
    source: { kind: 'huggingface', repo: 'ResembleAI/chatterbox' },
    // Emotion drives Chatterbox's `exaggeration`; it has no voice list and no
    // language argument — it is English with reference-audio cloning.
    supports: ['emotion', 'seed'],
    accelerator: 'NvidiaTeslaT4',
    coldRunMinutes: 8,
    verified: 'estimated',
    recommendedVramGb: 6,
    quantization: 'fp16',
    supportedInputs: ['text'],
    notes: 'The most natural delivery of the three. English only. Emotion sets exaggeration.',
  },
  {
    id: 'qwen3-tts-1.7b',
    label: 'Qwen3-TTS 1.7B',
    source: { kind: 'huggingface', repo: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice' },
    // No pitch: the model takes a voice and a style description, not a
    // frequency shift. No speed: it has no tempo control.
    supports: ['voice', 'language', 'emotion', 'seed'],
    accelerator: 'NvidiaTeslaT4',
    coldRunMinutes: 14,
    verified: 'estimated',
    recommendedVramGb: 8,
    quantization: 'fp16',
    supportedInputs: ['text'],
    notes: 'Multilingual and steerable. Run in fp16 here, not the bf16 its card shows.',
  },
];

export function findModel<TParam extends string>(
  models: readonly KaggleModelSpec<TParam>[],
  id: string,
): KaggleModelSpec<TParam> | undefined {
  return models.find((model) => model.id === id);
}

/**
 * What a notebook's `PARAMS["repo"]` should hold for a model.
 *
 * Empty for a custom notebook, which loads whatever the operator's body says
 * — the parameter is still passed so a custom body can read it without a
 * special case.
 */
export function repoOf(model: KaggleModelSpec<string>): string {
  switch (model.source.kind) {
    case 'huggingface':
      return model.source.repo;
    case 'kaggle':
      return model.source.ref;
    case 'custom':
      return '';
  }
}

/**
 * The widest frame range any video model accepts, for the node's schema.
 *
 * Derived rather than written down. The schema's bounds have to be the union
 * across every model — the *per-model* lattice is checked separately, in
 * `execute`, where the model is known — and a hand-written literal drifts the
 * moment a model with a different range is added. It did: adding LTX-Video,
 * which goes to 161 frames, left a `.max(81)` from the old set that rejected
 * a legal request before it reached the capability check.
 */
export function videoFrameBounds(): { min: number; max: number } {
  const shapes = Object.values(VIDEO_SHAPES);
  return {
    min: Math.min(...shapes.map((shape) => shape.minFrames)),
    max: Math.max(...shapes.map((shape) => shape.maxFrames)),
  };
}

/** The same, for the playback rates the models actually write. */
export function videoFpsBounds(): { min: number; max: number } {
  const rates = Object.values(VIDEO_SHAPES).map((shape) => shape.fps);
  return { min: Math.min(4, ...rates), max: Math.max(60, ...rates) };
}
