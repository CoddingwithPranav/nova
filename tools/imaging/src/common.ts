import { z } from 'zod';
import { artifactIdOf, ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';

/** The reference every file-producing node returns, matching every other tool's. */
export const fileOutputSchema = z.object({
  type: z.literal('file'),
  artifactId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
  previewable: z.boolean(),
});
export type FileOutput = z.infer<typeof fileOutputSchema>;

/** A source for these nodes is a photo or a drawing, never a 200 MB TIFF. */
export const MAX_INPUT_BYTES = 64 * 1024 * 1024;

/**
 * Where downloaded weights and language data live.
 *
 * **It must be writable.** transformers.js defaults to a `.cache` inside its
 * own `node_modules`, which the production image owns as root while the worker
 * runs as `node` — the embedder died with `EACCES` on exactly that. Compose
 * names a volume here so a model is fetched once and survives a deploy.
 */
export function modelsCacheDir(): string | undefined {
  return process.env['MODELS_CACHE_DIR'] || undefined;
}

/** Buffers an input image. libvips needs the whole file to decode it. */
export async function readImage(reference: unknown, ctx: ToolContext, field: string): Promise<{ bytes: Buffer; filename: string }> {
  const artifactId = artifactIdOf(reference);
  if (!artifactId) {
    throw new ToolPermanentError(`"${field}" is not a file reference.`, undefined, {
      remediation: 'Pick an image from the library, or bind it to an image an upstream node produced.',
    });
  }

  const artifact = await ctx.readArtifact(artifactId);
  if (artifact.bytes > MAX_INPUT_BYTES) {
    artifact.stream.destroy();
    throw new ToolPermanentError(
      `"${artifact.filename}" is ${Math.round(artifact.bytes / 1024 / 1024)} MB, too large for this node.`,
      undefined,
      { remediation: 'Downscale it with the Thumbnail Builder or the FFmpeg node first.' },
    );
  }

  const chunks: Buffer[] = [];
  for await (const chunk of artifact.stream) chunks.push(chunk as Buffer);
  return { bytes: Buffer.concat(chunks), filename: artifact.filename };
}

export function fileOutput(stored: { id: string; filename: string; mimeType: string; bytes: number }): FileOutput {
  return {
    type: 'file' as const,
    artifactId: stored.id,
    filename: stored.filename,
    mimeType: stored.mimeType,
    size: stored.bytes,
    previewable: true,
  };
}

/** The input's name without its extension, safe as a filename stem. */
export function stemOf(filename: string, fallback: string): string {
  const stem = filename.replace(/\.[^.]+$/, '');
  const cleaned = stem.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 80);
  return cleaned || fallback;
}

/** Resolving a module is the only health worth checking every minute. */
export async function importHealth(load: () => Promise<unknown>, what: string) {
  try {
    await load();
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  } catch (error) {
    return {
      status: 'UNAVAILABLE' as const,
      message: error instanceof Error ? error.message : `${what} is not available`,
      checkedAt: new Date().toISOString(),
    };
  }
}
