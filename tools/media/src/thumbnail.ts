import { z } from 'zod';
import {
  artifactIdOf,
  defineTool,
  fileReference,
  ToolPermanentError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';

/**
 * Compose a thumbnail.
 *
 * Resize, crop, overlay text, place a logo, export. Deliberately *not* image
 * generation — that is a separate piece of work with a GPU budget of its own.
 * This is the lightweight step that turns a frame the FFmpeg node pulled out of
 * the video into something with a title on it.
 *
 * `sharp` alone, with text rendered through an SVG overlay. `@napi-rs/canvas`
 * would give a real 2D context and nicer typography, and it is a second native
 * binary on a machine that is short of memory — for text on a rectangle, an SVG
 * layer costs nothing and needs no extra dependency.
 */


const POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center'] as const;
type Position = (typeof POSITIONS)[number];

const inputSchema = z.object({
  image: fileReference({ kinds: ['IMAGE'], describe: 'The base image' }),

  overlay: fileReference({ kinds: ['IMAGE'], describe: 'A logo or badge to place on top' }).optional(),

  width: z.number().int().min(16).max(4096).default(1280).describe('Output width'),
  height: z.number().int().min(16).max(4096).default(720).describe('Output height'),

  fit: ui(
    z
      .enum(['cover', 'contain', 'fill'])
      .default('cover')
      .describe('Cover crops to fill; contain letterboxes; fill stretches'),
    { control: 'select' },
  ),

  background: z
    .string()
    .max(32)
    .default('#000000')
    .describe('Colour behind a letterboxed image'),

  text: ui(z.string().max(300).optional().describe('Title to overlay'), { control: 'textarea' }),

  textPosition: ui(
    z.enum(POSITIONS).default('bottom-left').describe('Where the text sits'),
    { control: 'select', showWhen: { field: 'text', equals: [] } },
  ),

  fontSize: z.number().int().min(8).max(400).default(72).describe('Text size in pixels'),
  textColor: z.string().max(32).default('#ffffff').describe('Text colour'),
  /** Video thumbnails are seen over unpredictable footage; a plate keeps them legible. */
  textBackground: z
    .string()
    .max(32)
    .default('#00000099')
    .describe('Plate behind the text. Use `transparent` for none.'),

  logoPosition: ui(
    z.enum(POSITIONS).default('top-right').describe('Where the overlay sits'),
    { control: 'select' },
  ),
  logoWidth: z.number().int().min(8).max(2048).default(160).describe('Overlay width in pixels'),

  format: ui(
    z.enum(['jpeg', 'png', 'webp']).default('jpeg').describe('Output format'),
    { control: 'select' },
  ),
  quality: z.number().int().min(1).max(100).default(88).describe('JPEG/WebP quality'),
  filename: z.string().max(120).default('thumbnail').describe('Name, without an extension'),
});

const outputSchema = z.object({
  file: z.object({
    type: z.literal('file'),
    artifactId: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
    previewable: z.literal(true),
  }),
  width: z.number(),
  height: z.number(),
  format: z.string(),
});

/** A thumbnail source is a frame or a photo, never a 200 MB TIFF. */
const MAX_INPUT_BYTES = 64 * 1024 * 1024;

export const thumbnailTool = defineTool({
  id: 'thumbnail.build',
  name: 'Thumbnail Builder',
  version: '1.0.0',
  description: 'Resize, crop and caption an image, and place a logo on it.',
  category: 'media',
  inputSchema,
  outputSchema,

  // libvips is fast but holds the decoded image; a 4K frame is a few hundred
  // megabytes while it works.
  resources: { cpuCores: 1, memoryMb: 500 },
  timeoutMs: 120_000,
  retry: { attempts: 2, backoffMs: 2000 },
  idempotent: true,
  node: { icon: 'Image' },

  async healthCheck() {
    try {
      // Resolving the binding, not processing an image: this runs every 60
      // seconds. A missing native binary is the only failure worth catching.
      await import('sharp');
      return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
    } catch (error) {
      return {
        status: 'UNAVAILABLE' as const,
        message: error instanceof Error ? error.message : 'sharp is not available',
        checkedAt: new Date().toISOString(),
      };
    }
  },

  async execute(input, ctx) {
    // Imported here rather than at module scope: the registry loads every tool
    // into the API and the worker at boot, and libvips is a large thing to map
    // into two processes for a node that may never run.
    const sharpModule = await import('sharp');
    const sharp = sharpModule.default;

    const base = await readImage(input.image, ctx, 'image');
    await ctx.reportProgress(30, 'Resizing');

    let pipeline = sharp(base).resize(input.width, input.height, {
      fit: input.fit,
      background: input.background,
    });

    const layers: Array<{ input: Buffer; top: number; left: number }> = [];

    if (input.overlay) {
      await ctx.reportProgress(50, 'Placing the overlay');
      const logoBytes = await readImage(input.overlay, ctx, 'overlay');
      const logo = await sharp(logoBytes)
        // Height follows the width. Forcing both would distort a logo, which
        // is the one thing a logo must not be.
        .resize({ width: input.logoWidth })
        .png()
        .toBuffer({ resolveWithObject: true });

      layers.push({
        input: logo.data,
        ...place(input.logoPosition, input.width, input.height, logo.info.width, logo.info.height, 24),
      });
    }

    if (input.text?.trim()) {
      await ctx.reportProgress(65, 'Drawing the text');
      const overlay = textLayer({
        text: input.text,
        width: input.width,
        height: input.height,
        fontSize: input.fontSize,
        color: input.textColor,
        plate: input.textBackground,
        position: input.textPosition,
      });
      layers.push({ input: Buffer.from(overlay), top: 0, left: 0 });
    }

    if (layers.length > 0) pipeline = pipeline.composite(layers);

    pipeline =
      input.format === 'png'
        ? pipeline.png()
        : input.format === 'webp'
          ? pipeline.webp({ quality: input.quality })
          : pipeline.jpeg({ quality: input.quality, mozjpeg: true });

    await ctx.reportProgress(80, 'Encoding');
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });

    const stored = await ctx.saveArtifact(data, {
      filename: `${sanitize(input.filename)}.${input.format === 'jpeg' ? 'jpg' : input.format}`,
      kind: 'IMAGE',
      mimeType: `image/${input.format}`,
      metadata: { width: String(info.width), height: String(info.height) },
    });

    return toolResult(
      {
        file: {
          type: 'file' as const,
          artifactId: stored.id,
          filename: stored.filename,
          mimeType: stored.mimeType,
          size: stored.bytes,
          previewable: true as const,
        },
        width: info.width,
        height: info.height,
        format: input.format,
      },
      {
        metadata: { layers: layers.length, fit: input.fit },
        metrics: { bytes: stored.bytes, width: info.width, height: info.height },
      },
    );
  },
});

/**
 * The text layer, as an SVG the size of the canvas.
 *
 * A full-canvas overlay rather than a measured box: SVG does the wrapping and
 * the alignment, so nothing here has to measure a glyph — which is the part
 * that would genuinely need a canvas library.
 *
 * The text is XML-escaped. A title containing `&` or `<` would otherwise
 * produce invalid SVG, and libvips would fail the whole render on a character
 * a person is entitled to type.
 */
export function textLayer(input: {
  text: string;
  width: number;
  height: number;
  fontSize: number;
  color: string;
  plate: string;
  position: Position;
}): string {
  const padding = Math.round(input.fontSize * 0.5);
  const lineHeight = Math.round(input.fontSize * 1.25);

  // Wrapped on an approximation of glyph width — 0.55em is a good average for
  // a bold sans face. Exact metrics would need the font loaded, which is the
  // dependency this avoids; being a little conservative costs a narrower line.
  const perLine = Math.max(8, Math.floor((input.width - padding * 4) / (input.fontSize * 0.55)));
  const lines = wrap(input.text.trim(), perLine).slice(0, 4);

  const blockHeight = lines.length * lineHeight + padding * 2;
  const anchor = input.position.includes('right')
    ? 'end'
    : input.position === 'center'
      ? 'middle'
      : 'start';
  const x =
    anchor === 'end' ? input.width - padding * 2 : anchor === 'middle' ? input.width / 2 : padding * 2;
  const top = input.position.startsWith('top')
    ? padding
    : input.position === 'center'
      ? Math.round((input.height - blockHeight) / 2)
      : input.height - blockHeight - padding;

  const plate =
    input.plate && input.plate !== 'transparent'
      ? `<rect x="0" y="${top}" width="${input.width}" height="${blockHeight}" fill="${escapeXml(input.plate)}"/>`
      : '';

  const text = lines
    .map(
      (line, index) =>
        `<text x="${x}" y="${top + padding + (index + 1) * lineHeight - Math.round(lineHeight * 0.25)}" ` +
        `text-anchor="${anchor}" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" ` +
        `font-size="${input.fontSize}" font-weight="700" fill="${escapeXml(input.color)}">${escapeXml(line)}</text>`,
    )
    .join('');

  return `<svg width="${input.width}" height="${input.height}" xmlns="http://www.w3.org/2000/svg">${plate}${text}</svg>`;
}

export function wrap(text: string, perLine: number): string[] {
  const lines: string[] = [];
  let current = '';

  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (current === '') {
      current = word;
    } else if (current.length + 1 + word.length <= perLine) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function place(
  position: Position,
  canvasWidth: number,
  canvasHeight: number,
  width: number,
  height: number,
  margin: number,
): { top: number; left: number } {
  const top = position.startsWith('top')
    ? margin
    : position === 'center'
      ? Math.round((canvasHeight - height) / 2)
      : canvasHeight - height - margin;

  const left = position.endsWith('left')
    ? margin
    : position === 'center'
      ? Math.round((canvasWidth - width) / 2)
      : canvasWidth - width - margin;

  // Clamped: an overlay wider than the canvas would give sharp a negative
  // offset, which it refuses outright rather than cropping.
  return { top: Math.max(0, top), left: Math.max(0, left) };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function readImage(reference: unknown, ctx: ToolContext, field: string): Promise<Buffer> {
  const artifactId = artifactIdOf(reference);
  if (!artifactId) {
    throw new ToolPermanentError(`"${field}" is not a file reference.`, undefined, {
      remediation: 'Bind it to an image produced by an upstream node.',
    });
  }

  const artifact = await ctx.readArtifact(artifactId);
  if (artifact.bytes > MAX_INPUT_BYTES) {
    artifact.stream.destroy();
    throw new ToolPermanentError(
      `"${artifact.filename}" is ${Math.round(artifact.bytes / 1024 / 1024)} MB, too large for a thumbnail source.`,
      undefined,
      { remediation: 'Downscale it with the FFmpeg node first.' },
    );
  }

  // Buffered rather than streamed, unlike the video path: libvips needs the
  // whole image to decode it, and a thumbnail source is megabytes rather than
  // gigabytes.
  const chunks: Buffer[] = [];
  for await (const chunk of artifact.stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function sanitize(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '');
  return cleaned || 'thumbnail';
}
