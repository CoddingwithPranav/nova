import { z } from 'zod';
import { defineTool, fileReference, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { fileOutput, fileOutputSchema, importHealth, readImage, stemOf } from './common.js';
import { classifyModelError } from './remove-background.js';
import { loadVtracer, PRESET_IDS, PRESETS, vectorizeImage } from './vector-core.js';

/** The fields a trace shares with the cut-out-and-trace node. */
export const traceFields = {
  preset: ui(
    z
      .enum(['auto', ...PRESET_IDS])
      .default('auto')
      .describe('How to trace it. Auto picks logo, illustration or photo from the colours in the image.'),
    {
      control: 'select',
      options: [
        { value: 'auto', label: 'Auto — chosen from the image' },
        ...PRESET_IDS.map((id) => ({ value: id, label: PRESETS[id].label })),
      ],
    },
  ),

  maxSide: z
    .number()
    .int()
    .min(128)
    .max(4000)
    .optional()
    .describe('Downscale to this longest side before tracing. The preset decides when empty.'),

  optimize: z.boolean().default(true).describe('Shrink the SVG with SVGO'),
};

const inputSchema = z.object({
  image: fileReference({ kinds: ['IMAGE'], describe: 'The logo, drawing or photo to trace' }),
  ...traceFields,
});

export const vectorOutputSchema = z.object({
  file: fileOutputSchema,
  /** The SVG markup itself, for a node that wants text rather than a file. */
  svg: z.string(),
  width: z.number(),
  height: z.number(),
  paths: z.number(),
  preset: z.string(),
});

/** A result over this is left out of the output's `svg` field; the file always has it. */
export const INLINE_SVG_LIMIT = 256 * 1024;

export const vectorizeTool = defineTool({
  id: 'image.vectorize',
  name: 'Image to SVG',
  version: '1.0.0',
  description: 'Trace an image into a scalable SVG with vtracer — logos, illustrations, pixel art, line art or photos.',
  category: 'image',
  inputSchema,
  outputSchema: vectorOutputSchema,

  // 0.2 s for a logo, ~1.4 s for a 1600×2000 photo; the decoded RGBA is what
  // costs memory.
  resources: { cpuCores: 1, memoryMb: 800 },
  timeoutMs: 5 * 60_000,
  retry: { attempts: 2, backoffMs: 2000 },
  idempotent: true,
  node: { icon: 'PenTool', label: 'Image to SVG' },

  healthCheck: () => importHealth(loadVtracer, 'vtracer'),

  async execute(input, ctx) {
    const started = Date.now();
    const source = await readImage(input.image, ctx, 'image');
    await ctx.reportProgress(20, 'Tracing');
    ctx.signal.throwIfAborted();

    const result = await vectorizeImage(source.bytes, input.preset, {
      maxSide: input.maxSide,
      optimize: input.optimize,
    }).catch((error: unknown) => {
      throw classifyModelError(error);
    });

    await ctx.reportProgress(85, `${result.paths} shapes — storing the SVG`);
    const stored = await ctx.saveArtifact(Buffer.from(result.svg, 'utf8'), {
      filename: `${stemOf(source.filename, 'image')}.svg`,
      kind: 'IMAGE',
      mimeType: 'image/svg+xml',
      metadata: { width: String(result.width), height: String(result.height), preset: result.preset },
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
      },
      {
        metadata: { preset: result.preset, optimized: input.optimize },
        metrics: { durationMs: Date.now() - started, bytes: stored.bytes, paths: result.paths },
      },
    );
  },
});
