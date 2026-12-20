import { z } from 'zod';
import { defineTool } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { fileOutput, fileOutputSchema, importHealth, readImage, stemOf } from './common.js';
import { removeBackground } from './background-core.js';
import { classifyModelError, cutoutFields } from './remove-background.js';
import { INLINE_SVG_LIMIT, traceFields, vectorOutputSchema } from './vectorize.js';
import { vectorizeImage } from './vector-core.js';

/**
 * Background → Vector in one node: cut the subject out, then trace the
 * transparent cut-out into an SVG.
 *
 * The same two functions the Remove Background and Image to SVG nodes call —
 * not a second implementation — kept as one node because the intermediate
 * PNG is rarely wanted. A graph that wants it uses the two nodes (the
 * "Background → Vector" template does).
 */

const inputSchema = z.object({
  ...cutoutFields,
  ...traceFields,
  keepCutout: z.boolean().default(false).describe('Also store the transparent PNG between the two steps'),
});

const outputSchema = vectorOutputSchema.extend({
  cutout: fileOutputSchema.nullable(),
});

export const cutoutVectorTool = defineTool({
  id: 'image.cutout-vector',
  name: 'Background to Vector',
  version: '1.0.0',
  description: 'Cut the subject out of an image and trace it into a transparent SVG.',
  category: 'image',
  inputSchema,
  outputSchema,

  resources: { cpuCores: 2, memoryMb: 1500, concurrency: 1 },
  timeoutMs: 10 * 60_000,
  retry: { attempts: 2, backoffMs: 5000 },
  idempotent: true,
  node: { icon: 'Shapes', label: 'Background to Vector' },

  healthCheck: () => importHealth(() => import('sharp'), 'sharp'),

  async execute(input, ctx) {
    const started = Date.now();
    const source = await readImage(input.image, ctx, 'image');
    const stem = stemOf(source.filename, 'image');

    const cutout = await removeBackground(source.bytes, {
      model: input.model,
      hardness: input.hardness,
      feather: input.feather,
      background: null,
      format: 'png',
      maxSide: 3000,
      signal: ctx.signal,
      // The cut-out is the first 60 % of the bar.
      onProgress: (percent, message) => ctx.reportProgress(Math.round(percent * 0.6), message),
    }).catch((error: unknown) => {
      throw classifyModelError(error);
    });

    const cutoutFile = input.keepCutout
      ? fileOutput(
          await ctx.saveArtifact(cutout.data, {
            filename: `${stem}-cutout.png`,
            kind: 'IMAGE',
            mimeType: 'image/png',
            metadata: { width: String(cutout.width), height: String(cutout.height), model: input.model },
          }),
        )
      : null;

    await ctx.reportProgress(65, 'Tracing the cut-out');
    ctx.signal.throwIfAborted();
    const result = await vectorizeImage(cutout.data, input.preset, { maxSide: input.maxSide, optimize: input.optimize });

    await ctx.reportProgress(90, `${result.paths} shapes — storing the SVG`);
    const stored = await ctx.saveArtifact(Buffer.from(result.svg, 'utf8'), {
      filename: `${stem}-vector.svg`,
      kind: 'IMAGE',
      mimeType: 'image/svg+xml',
      metadata: { width: String(result.width), height: String(result.height), preset: result.preset, model: input.model },
    });

    await ctx.reportProgress(100, 'Done');
    return toolResult(
      {
        file: fileOutput(stored),
        svg: result.svg.length <= INLINE_SVG_LIMIT ? result.svg : '',
        width: result.width,
        height: result.height,
        paths: result.paths,
        preset: result.preset,
        cutout: cutoutFile,
      },
      {
        metadata: { model: input.model, preset: result.preset },
        metrics: { durationMs: Date.now() - started, bytes: stored.bytes, paths: result.paths },
      },
    );
  },
});
