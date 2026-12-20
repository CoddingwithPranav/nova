import { modelsCacheDir } from './common.js';

/**
 * Background removal, ported from vectorize-studio.
 *
 * transformers.js on onnxruntime-node — the same runtime Nova's embedder
 * already loads — with the model's matte applied to the *original* image by
 * sharp, so a 1024-px prediction never becomes a 1024-px result.
 */

export interface ModelInfo {
  label: string;
  repo: string;
  dtype: 'q8' | 'fp32';
  /**
   * The architecture to load the weights as, when the repo's config.json
   * declares one transformers.js does not recognise (RMBG-1.4 says
   * "SegformerForSemanticSegmentation" but is IS-Net based).
   */
  modelType?: 'isnet';
  /** The side the processor resizes to — no point feeding a larger image. */
  inputSize: number;
}

export const MODELS = {
  rmbg: {
    label: 'RMBG-1.4 — best with hair and fur (non-commercial licence)',
    repo: 'briaai/RMBG-1.4',
    dtype: 'q8',
    modelType: 'isnet',
    inputSize: 1024,
  },
  isnet: {
    label: 'ISNet — general purpose, Apache-2.0',
    repo: 'onnx-community/ISNet-ONNX',
    dtype: 'q8',
    inputSize: 1024,
  },
} as const satisfies Record<string, ModelInfo>;

export type ModelId = keyof typeof MODELS;
export const MODEL_IDS = Object.keys(MODELS) as [ModelId, ...ModelId[]];

/** Single-channel alpha matte (0 = background, 255 = foreground). */
export interface Mask {
  data: Uint8Array;
  width: number;
  height: number;
}

/**
 * Remap a matte with a contrast curve around 50 %.
 * hardness 0 → unchanged, 1 → binary threshold. Pure; returns a new mask.
 */
export function refineMask(mask: Mask, hardness: number): Mask {
  const h = Math.min(1, Math.max(0, hardness));
  if (h === 0) return mask;
  // The transition band shrinks from 255 to ~1 as hardness grows.
  const band = Math.max(1, 255 * (1 - h));
  const lo = 127.5 - band / 2;
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.max(0, Math.min(255, Math.round(((v - lo) / band) * 255)));
  const out = new Uint8Array(mask.data.length);
  for (let i = 0; i < out.length; i++) out[i] = lut[mask.data[i]!]!;
  return { data: out, width: mask.width, height: mask.height };
}

/** The alpha channel of an interleaved pixel buffer. */
export function alphaChannel(data: ArrayLike<number>, width: number, height: number, channels: number): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let i = 0, j = channels - 1; i < out.length; i++, j += channels) out[i] = data[j]!;
  return out;
}

type Segmenter = (input: unknown) => Promise<unknown>;

/**
 * One model resident at a time, held for the life of the worker: loading
 * costs seconds, and the worker is short of memory for two.
 */
let current: { id: ModelId; pipe: Promise<Segmenter & { dispose?: () => Promise<void> }> } | null = null;

async function load(id: ModelId, onDownload?: (fraction: number) => void) {
  if (current?.id === id) return current.pipe;
  const previous = current;
  const info: ModelInfo = MODELS[id];

  const pipe = (async () => {
    const { AutoConfig, env, pipeline } = await import('@huggingface/transformers');
    const cacheDir = modelsCacheDir();
    if (cacheDir) env.cacheDir = cacheDir;
    env.allowLocalModels = true;

    const config = await AutoConfig.from_pretrained(info.repo);
    if (info.modelType) (config as unknown as { model_type: string }).model_type = info.modelType;
    return (await pipeline('background-removal', info.repo, {
      config,
      dtype: info.dtype,
      progress_callback: (p: { status: string; progress?: number }) => {
        if (p.status === 'progress_total' && typeof p.progress === 'number') onDownload?.(p.progress / 100);
      },
    })) as unknown as Segmenter & { dispose?: () => Promise<void> };
  })();

  current = { id, pipe };
  pipe.catch(() => {
    if (current?.pipe === pipe) current = null;
  });
  previous?.pipe.then((p) => p.dispose?.()).catch(() => {});
  return pipe;
}

export interface CutoutOptions {
  model: ModelId;
  /** Gaussian blur on the matte edge, px at output resolution. */
  feather: number;
  /** 0 = soft matte as predicted, 1 = hard cut-out. */
  hardness: number;
  /** A CSS colour for a solid background, or null for transparent. */
  background: string | null;
  format: 'png' | 'webp';
  /** Caps the output's longest side — a 60-megapixel original is gigabytes of raw pixels. */
  maxSide: number;
  signal?: AbortSignal | undefined;
  onProgress?: ((percent: number, message: string) => Promise<void> | void) | undefined;
}

export interface Cutout {
  data: Buffer;
  width: number;
  height: number;
  mimeType: string;
  /** Share of the frame the matte kept, 0..1 — a near-zero one means the model found no subject. */
  coverage: number;
}

export async function removeBackground(bytes: Buffer, options: CutoutOptions): Promise<Cutout> {
  const sharp = (await import('sharp')).default;
  const { RawImage } = await import('@huggingface/transformers');

  await options.onProgress?.(10, `Loading ${MODELS[options.model].repo}`);
  const segment = await load(options.model, (f) => void options.onProgress?.(10 + Math.round(f * 30), 'Downloading the model'));
  options.signal?.throwIfAborted();

  // The original, upright, capped, as raw RGB — the matte is applied to this.
  const original = await sharp(bytes)
    .rotate()
    .resize({ width: options.maxSide, height: options.maxSide, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = original.info;

  // The model's copy, at its native input size.
  const inputSize = MODELS[options.model].inputSize;
  const small = await sharp(original.data, { raw: { width, height, channels: 3 } })
    .resize({ width: inputSize, height: inputSize, fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });

  await options.onProgress?.(50, 'Finding the subject');
  const input = new RawImage(new Uint8ClampedArray(small.data), small.info.width, small.info.height, 3);
  // The pipeline returns the input with the predicted matte as alpha; only the alpha is kept.
  const result = await segment(input);
  const cutout = (Array.isArray(result) ? result[0] : result) as { data: ArrayLike<number>; width: number; height: number; channels: number };
  options.signal?.throwIfAborted();

  await options.onProgress?.(75, 'Composing');
  const mask = refineMask(
    { data: alphaChannel(cutout.data, cutout.width, cutout.height, cutout.channels), width: cutout.width, height: cutout.height },
    options.hardness,
  );

  let matte = sharp(Buffer.from(mask.data), { raw: { width: mask.width, height: mask.height, channels: 1 } }).resize(width, height, {
    fit: 'fill',
    kernel: 'cubic',
  });
  if (options.feather > 0) matte = matte.blur(Math.max(0.3, options.feather));
  const alpha = await matte.extractChannel(0).raw().toBuffer();

  let kept = 0;
  for (let i = 0; i < alpha.length; i++) kept += alpha[i]!;
  const coverage = kept / (alpha.length * 255);

  let out = sharp(original.data, { raw: { width, height, channels: 3 } }).joinChannel(alpha, {
    raw: { width, height, channels: 1 },
  });
  if (options.background) out = out.flatten({ background: options.background });

  const data =
    options.format === 'webp'
      ? await out.webp({ quality: 95, alphaQuality: 100 }).toBuffer()
      : await out.png({ compressionLevel: 9 }).toBuffer();

  return { data, width, height, mimeType: `image/${options.format}`, coverage };
}
