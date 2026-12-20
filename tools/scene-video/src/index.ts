import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { videoSpecFrom, videoSpecInputSchema, videoFrameCount } from '@homelab/antigravity';
import { toolResult, type ToolHealth } from '@homelab/shared';
import { defineTool, ToolCancelledError, type ToolContext } from '@homelab/tool-sdk';
import { z } from 'zod';
import { renderSceneVideo } from './render.js';

/**
 * A scene video, rendered by Remotion from bounded title/body parameters.
 *
 * The standalone server had its own job manager for this — a FIFO, a progress
 * file, cancellation, and a sweep that marked interrupted renders failed after
 * a restart. **All of that is deleted**, because it is what a Job already is:
 * admission, progress, cancellation, retries and orphan recovery come from the
 * pipeline (ADR 0005), and a render the worker dies during is retried rather
 * than lost.
 *
 * What stays is the security property. Callers hand over headings, bodies,
 * colours and durations, and nothing else: no JSX, no component name, no
 * code. `videoSpecInputSchema` strips what it was not asked for, and the
 * composition renders only those fields.
 */

const outputSchema = z.object({
  video: z.object({
    type: z.literal('file'),
    artifactId: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
    previewable: z.boolean(),
  }),
  artifactId: z.string(),
  width: z.number(),
  height: z.number(),
  fps: z.number(),
  durationSeconds: z.number(),
  frames: z.number(),
});

async function healthCheck(): Promise<ToolHealth> {
  // Whether a Chromium exists is a real question; whether Remotion can bundle
  // is not one worth answering every minute.
  const { findExecutable } = await import('@homelab/browser');
  const checkedAt = new Date().toISOString();
  return findExecutable()
    ? { status: 'HEALTHY', checkedAt }
    : {
        status: 'UNAVAILABLE',
        checkedAt,
        message: 'No Chromium found. Install one or set BROWSER_EXECUTABLE_PATH.',
      };
}

export const sceneVideoTool = defineTool({
  id: 'video.scene',
  name: 'Scene Video',
  description:
    'Renders a short title-and-body video from up to eight scenes, each with its own accent colour and duration. One trusted composition; no code is accepted.',
  version: '1.0.0',
  category: 'media',
  inputSchema: videoSpecInputSchema,
  outputSchema,
  // A 60-second clip at 1080p is a few minutes on a small CPU; the budget
  // outlives the slow case rather than the typical one.
  timeoutMs: 15 * 60_000,
  retry: { attempts: 2, backoffMs: 10_000 },
  // A re-render of the same spec is the same file. Nothing external is spent.
  idempotent: true,
  // Measured on a first real render and rounded up. This contends for local
  // CPU, not an account, so it is a resource claim rather than a pool.
  resources: { cpuCores: 2, memoryMb: 2048 },
  healthCheck,
  node: { icon: 'Clapperboard' },
  execute: async (raw, ctx: ToolContext) => {
    const input = videoSpecInputSchema.parse(raw);
    const spec = videoSpecFrom(input);
    const frames = videoFrameCount(spec);

    await ctx.reportProgress(2, 'Bundling the composition');
    const dir = await mkdtemp(join(tmpdir(), 'scene-video-'));
    const outputLocation = join(dir, 'scene.mp4');

    try {
      let lastReported = 0;
      await renderSceneVideo({
        spec,
        outputLocation,
        signal: ctx.signal,
        onProgress: (fraction) => {
          // Rendering is 5–90 of the bar; the rest is storing the file.
          const percent = Math.round(5 + fraction * 85);
          if (percent - lastReported >= 2) {
            lastReported = percent;
            void ctx.reportProgress(percent, `Rendering ${Math.round(fraction * 100)}%`);
          }
        },
      });

      if (ctx.signal.aborted) throw new ToolCancelledError(ctx.jobId);

      await ctx.reportProgress(92, 'Storing');
      const { size } = await stat(outputLocation);
      const filename = `${slug(spec.title)}.mp4`;

      // A stream, so a 60-second clip is never resident in the worker.
      const stored = await ctx.saveArtifact(createReadStream(outputLocation), {
        filename,
        kind: 'VIDEO',
        mimeType: 'video/mp4',
        maxBytes: size,
        metadata: {
          title: spec.title,
          width: spec.width,
          height: spec.height,
          fps: spec.fps,
          scenes: spec.scenes.length,
          frames,
        },
      });

      await ctx.reportProgress(100, 'Rendered');

      const durationSeconds = spec.scenes.reduce((total, scene) => total + scene.durationSeconds, 0);
      return toolResult(
        {
          video: {
            type: 'file' as const,
            artifactId: stored.id,
            filename,
            mimeType: 'video/mp4',
            size,
            previewable: true,
          },
          artifactId: stored.id,
          width: spec.width,
          height: spec.height,
          fps: spec.fps,
          durationSeconds,
          frames,
        },
        {
          metadata: { renderer: 'remotion', composition: 'SceneVideo' },
          metrics: { bytes: size, frames, durationSeconds },
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
});

function slug(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || 'scene-video';
}
