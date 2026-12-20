import { z } from 'zod';
import { defineTool, fileReference, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { fileOutput, fileOutputSchema, importHealth, readImage, stemOf } from './common.js';
import { MODEL_IDS, MODELS, removeBackground } from './background-core.js';

/** The fields a cut-out shares with the cut-out-and-trace node. */
export const cutoutFields = {
  image: fileReference({ kinds: ['IMAGE'], describe: 'The photo or picture to cut the subject out of' }),

  model: ui(z.enum(MODEL_IDS).default('rmbg').describe('Which segmentation model finds the subject'), {
    control: 'select',
    options: MODEL_IDS.map((id) => ({ value: id, label: MODELS[id].label })),
  }),

  hardness: z
    .number()
    .min(0)
    .max(1)
    .default(0.25)
    .describe('0 keeps the soft matte as predicted; 1 is a hard cut-out edge'),

  feather: z.number().min(0).max(20).default(0).describe('Blur the edge by this many pixels'),
};

const inputSchema = z.object({
  ...cutoutFields,

  background: z
    .string()
    .max(32)
    .optional()
    .describe('A solid colour behind the subject (e.g. #ffffff). Transparent when empty.'),

  format: ui(z.enum(['png', 'webp']).default('png').describe('PNG keeps full transparency; WebP is smaller'), {
    control: 'select',
  }),

  maxSide: z.number().int().min(256).max(6000).default(4096).describe('Cap on the output\'s longest side, in pixels'),
});

const outputSchema = z.object({
  file: fileOutputSchema,
  width: z.number(),
  height: z.number(),
  model: z.string(),
  /** Share of the frame kept, 0..1. */
  coverage: z.number(),
});

export const removeBackgroundTool = defineTool({
  id: 'image.remove-background',
  name: 'Remove Background',
  version: '1.0.0',
  description: 'Cut the subject out of an image on the lab\'s own CPU — RMBG-1.4 or ISNet, transparent PNG out.',
  category: 'image',
  inputSchema,
  outputSchema,

  // Measured by vectorize-studio at ~5 s warm on two cores; the first run
  // downloads ~44 MB of weights. onnxruntime takes every core it is given,
  // so one at a time.
  resources: { cpuCores: 2, memoryMb: 1500, concurrency: 1 },
  timeoutMs: 10 * 60_000,
  retry: { attempts: 2, backoffMs: 5000 },
  idempotent: true,
  node: { icon: 'Scissors', label: 'Remove Background' },

  healthCheck: () => importHealth(() => import('sharp'), 'sharp'),

  async execute(input, ctx) {
    const started = Date.now();
    const source = await readImage(input.image, ctx, 'image');
    await ctx.reportProgress(5, `Read ${source.filename}`);

    const cutout = await removeBackground(source.bytes, {
      model: input.model,
      hardness: input.hardness,
      feather: input.feather,
      background: input.background?.trim() || null,
      format: input.format,
      maxSide: input.maxSide,
      signal: ctx.signal,
      onProgress: (percent, message) => ctx.reportProgress(percent, message),
    }).catch((error: unknown) => {
      throw classifyModelError(error);
    });

    if (cutout.coverage < 0.002) {
      ctx.logger.warn('The model kept almost nothing — it found no clear subject in this image.');
    }

    await ctx.reportProgress(90, 'Storing the cut-out');
    const stored = await ctx.saveArtifact(cutout.data, {
      filename: `${stemOf(source.filename, 'image')}-cutout.${input.format}`,
      kind: 'IMAGE',
      mimeType: cutout.mimeType,
      metadata: { width: String(cutout.width), height: String(cutout.height), model: input.model },
    });

    await ctx.reportProgress(100, 'Done');
    return toolResult(
      {
        file: fileOutput(stored),
        width: cutout.width,
        height: cutout.height,
        model: input.model,
        coverage: Math.round(cutout.coverage * 1000) / 1000,
      },
      {
        metadata: { model: input.model, hardness: input.hardness, feather: input.feather },
        metrics: { durationMs: Date.now() - started, bytes: stored.bytes, width: cutout.width, height: cutout.height },
      },
    );
  },
});

/**
 * A download that failed is the network's fault and worth retrying; an image
 * sharp cannot decode is the input's, and is not.
 */
export function classifyModelError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error));
  if (error.name === 'AbortError' || error.name.startsWith('Tool')) return error;
  if (/unsupported image format|Input buffer contains unsupported|corrupt|bad seek/i.test(error.message)) {
    return new ToolPermanentError(`That file could not be read as an image: ${error.message}`, error, {
      remediation: 'Use a PNG, JPEG, WebP, GIF or TIFF.',
    });
  }
  return error;
}
