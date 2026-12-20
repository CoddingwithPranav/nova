import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { EDITOR_RENDER_TOOL_ID, durationOf, parseProbe, timelineSchema, toolResult, type MediaProbe, type ToolHealth } from '@homelab/shared';
import { defineTool, ToolCancelledError, ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { compileTimeline, whyNotFfmpeg, type SourceFile } from './compile.js';
import { renderWithRemotion, serveFiles } from './render.js';
import { buildAss } from './ass.js';
import { FONTS_DIR } from './fonts.js';

export { compileTimeline, whyNotFfmpeg } from './compile.js';

/**
 * Exports an editor timeline to one video file (docs/editor.md, ADR 0041).
 *
 * An ordinary Job, so an export survives a closed tab, queues behind the
 * machine's real capacity and lands in Files like anything else. Two engines,
 * picked by `whyNotFfmpeg`: a plain cut list is one ffmpeg filtergraph;
 * anything the filtergraph would draw differently from the Player goes
 * through Remotion with the very composition the Player used.
 */

const inputSchema = z.object({
  timeline: timelineSchema.describe('The editor timeline to render.'),
  quality: z.enum(['draft', 'final']).default('final').describe('Draft renders fast at lower quality.'),
  format: z.enum(['mp4', 'webm']).default('mp4').describe('Container: MP4 (H.264) or WebM (VP9).'),
  filename: z.string().max(120).optional().describe('Name for the exported file, without extension.'),
  engine: z.enum(['auto', 'ffmpeg', 'remotion']).default('auto').describe('Auto picks ffmpeg when it can draw the timeline exactly.'),
});

const outputSchema = z.object({
  video: z.object({ type: z.literal('file'), artifactId: z.string(), filename: z.string(), mimeType: z.string(), size: z.number(), previewable: z.boolean() }),
  artifactId: z.string(),
  durationSeconds: z.number(),
  engine: z.enum(['ffmpeg', 'remotion']),
  width: z.number(),
  height: z.number(),
});

let cachedFfmpeg: string | null = null;
async function ffmpegPath(): Promise<string> {
  if (cachedFfmpeg) return cachedFfmpeg;
  const override = process.env['FFMPEG_PATH'];
  if (override) return (cachedFfmpeg = override);
  const module = (await import('ffmpeg-static')) as unknown as { default: string | null };
  if (!module.default) throw new Error('No ffmpeg binary. Set FFMPEG_PATH, or reinstall so ffmpeg-static can download one.');
  return (cachedFfmpeg = module.default);
}

function runFfmpeg(args: string[], signal: AbortSignal, onSeconds?: (seconds: number) => void): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    void ffmpegPath().then((binary) => {
      const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const err: Buffer[] = [];
      const onAbort = (): void => {
        child.kill('SIGKILL');
      };
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        const match = /out_time_us=(\d+)/.exec(chunk.toString('utf8'));
        if (match && onSeconds) onSeconds(Number(match[1]) / 1e6);
      });
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
      child.on('error', reject);
      child.on('close', (code) => {
        signal.removeEventListener('abort', onAbort);
        const stderr = Buffer.concat(err).toString('utf8');
        if (signal.aborted) reject(new ToolCancelledError('export'));
        else if (code === 0 || onSeconds === undefined) resolvePromise(stderr);
        else reject(new Error(stderr.trim().slice(-800) || `ffmpeg exited ${code}`));
      });
    }, reject);
  });
}

async function probe(path: string, signal: AbortSignal): Promise<MediaProbe> {
  return parseProbe(await runFfmpeg(['-hide_banner', '-nostdin', '-i', path], signal));
}

async function healthCheck(): Promise<ToolHealth> {
  const { findExecutable } = await import('@homelab/browser');
  const checkedAt = new Date().toISOString();
  try {
    await ffmpegPath();
  } catch (error) {
    return { status: 'UNAVAILABLE', checkedAt, message: (error as Error).message };
  }
  return findExecutable()
    ? { status: 'HEALTHY', checkedAt }
    : { status: 'DEGRADED', checkedAt, message: 'No Chromium: only plain cut timelines can export. Set BROWSER_EXECUTABLE_PATH.' };
}

export const editorRenderTool = defineTool({
  id: EDITOR_RENDER_TOOL_ID,
  name: 'Editor Export',
  description: 'Renders an editor timeline — clips, sound, text, captions, transitions — to one video file.',
  version: '1.0.0',
  category: 'media',
  inputSchema,
  outputSchema,
  timeoutMs: 45 * 60_000,
  retry: { attempts: 2, backoffMs: 15_000 },
  // The same timeline renders the same file; nothing external is spent.
  idempotent: true,
  resources: { cpuCores: 2, memoryMb: 2048 },
  healthCheck,
  node: { icon: 'Film' },
  execute: async (raw, ctx: ToolContext) => {
    const input = inputSchema.parse(raw);
    const timeline = input.timeline;
    if (timeline.items.some((i) => i.type === 'pending')) {
      throw new ToolPermanentError('The timeline still has generating or failed items.', undefined, { remediation: 'Finish or remove them in the editor, then export again.' });
    }
    const total = durationOf(timeline);
    const dir = await mkdtemp(join(tmpdir(), 'editor-render-'));
    try {
      // ---- Bring every referenced file to disk (5–25% of the bar) ----
      const assetIds = [...new Set(timeline.items.flatMap((i) => (i.type === 'media' ? [i.assetId] : [])))];
      const files: Record<string, SourceFile & { mimeType: string }> = {};
      for (const [index, assetId] of assetIds.entries()) {
        let opened;
        try {
          opened = await ctx.readArtifact(assetId);
        } catch (error) {
          throw new ToolPermanentError(`A file on the timeline is gone (${assetId}).`, error, { remediation: 'Replace or remove it in the editor.' });
        }
        const path = join(dir, `src-${index}`);
        await pipeline(opened.stream, createWriteStream(path));
        files[assetId] = { path, mimeType: opened.mimeType, probe: await probe(path, ctx.signal) };
        await ctx.reportProgress(5 + Math.round(((index + 1) / assetIds.length) * 20), `Fetched ${index + 1} of ${assetIds.length} files`);
      }

      const ext = input.format;
      const output = join(dir, `export.${ext}`);
      const reason = whyNotFfmpeg(timeline);
      const engine = input.engine === 'auto' ? (reason === null ? 'ffmpeg' : 'remotion') : input.engine;
      if (engine === 'ffmpeg' && reason !== null) {
        throw new ToolPermanentError(`ffmpeg cannot draw this timeline: ${reason}.`, undefined, { remediation: 'Use the auto or remotion engine.' });
      }
      let lastReported = 25;
      const report = (fraction: number, label: string): void => {
        const percent = Math.round(25 + Math.min(1, fraction) * 65);
        if (percent - lastReported >= 2) {
          lastReported = percent;
          void ctx.reportProgress(percent, label);
        }
      };

      if (engine === 'ffmpeg') {
        await ctx.reportProgress(26, 'Rendering with ffmpeg');
        // Titles and captions go to libass as one .ass file beside the sources.
        const ass = buildAss(timeline);
        const assPath = ass ? join(dir, 'titles.ass') : undefined;
        if (ass && assPath) await writeFile(assPath, ass, 'utf8');
        await runFfmpeg(
          compileTimeline({ timeline, files, output, quality: input.quality, format: input.format, ...(assPath ? { assPath, fontsDir: FONTS_DIR } : {}) }),
          ctx.signal,
          (s) => report(s / (total / timeline.fps), 'Rendering'),
        );
      } else {
        await ctx.reportProgress(26, reason ? `Rendering with Remotion (${reason})` : 'Rendering with Remotion');
        // The fonts ride the same loopback server as the media, under `fonts/`.
        const served = await serveFiles(files, FONTS_DIR);
        try {
          await renderWithRemotion({ timeline, assets: served.urls, fontBase: served.fontBase, outputLocation: output, format: input.format, quality: input.quality, signal: ctx.signal, onProgress: (f) => report(f, `Rendering ${Math.round(f * 100)}%`) });
        } finally {
          await served.close();
        }
      }
      if (ctx.signal.aborted) throw new ToolCancelledError(ctx.jobId);

      await ctx.reportProgress(92, 'Storing');
      const { size } = await stat(output);
      const filename = `${slug(input.filename ?? 'export')}.${ext}`;
      const mimeType = ext === 'webm' ? 'video/webm' : 'video/mp4';
      const stored = await ctx.saveArtifact(createReadStream(output), {
        filename,
        kind: 'VIDEO',
        mimeType,
        maxBytes: size,
        metadata: { engine, width: timeline.width, height: timeline.height, fps: timeline.fps, frames: total, source: 'editor' },
      });
      await ctx.reportProgress(100, 'Exported');
      const durationSeconds = total / timeline.fps;
      return toolResult(
        {
          video: { type: 'file' as const, artifactId: stored.id, filename, mimeType, size, previewable: true },
          artifactId: stored.id,
          durationSeconds,
          engine,
          width: timeline.width,
          height: timeline.height,
        },
        { metadata: { engine, ...(reason ? { remotionBecause: reason } : {}) }, metrics: { bytes: size, frames: total, durationSeconds } },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
});

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'export';
}
export { FONTS_DIR } from './fonts.js';
