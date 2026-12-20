import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle } from '@remotion/bundler';
import { makeCancelSignal, renderMedia, selectComposition } from '@remotion/renderer';
import { findExecutable } from '@homelab/browser';
import type { Timeline } from '@homelab/shared';

/**
 * The Remotion path of `editor.render`: the same `TimelineComposition` the
 * Player previews, rendered frame by frame in the lab's own Chromium (never a
 * downloaded one — `tools/scene-video/src/render.ts` explains why).
 *
 * The composition loads media by URL, and the files are this job's own, read
 * through `ctx.readArtifact` into a temp dir. `serveFiles` hands them to
 * Chromium from a loopback server that lives exactly as long as the render
 * and serves only the files it was given — nothing external is fetched.
 */

const ENTRY_POINT = resolve(dirname(fileURLToPath(import.meta.url)), '../remotion/index.tsx');
const COMPOSITION_ID = 'EditorTimeline';
const FRAME_TIMEOUT_MS = 180_000;

let bundlePromise: Promise<string> | null = null;
function serveUrl(): Promise<string> {
  bundlePromise ??= bundle({ entryPoint: ENTRY_POINT }).catch((error: unknown) => {
    bundlePromise = null;
    throw error;
  });
  return bundlePromise;
}

export interface ServedFiles {
  /** asset id → URL on the loopback server. */
  urls: Record<string, string>;
  /** Where the fonts are served, when a fonts directory was given. */
  fontBase?: string;
  close(): Promise<void>;
}

/** Serves exactly these files, by opaque name, on 127.0.0.1, with Range support for seeking. */
export async function serveFiles(files: Record<string, { path: string; mimeType: string }>, fontsDir?: string): Promise<ServedFiles> {
  const byName = new Map<string, { path: string; mimeType: string }>();
  const names = new Map<string, string>();
  Object.entries(files).forEach(([assetId, file], index) => {
    const name = `f${index}`;
    byName.set(name, file);
    names.set(assetId, name);
  });
  const server: Server = createServer((req, res) => {
    void (async () => {
      const name = decodeURIComponent((req.url ?? '/').split('?')[0]!.slice(1));
      // `fonts/<file>.ttf` — a bare file name only, never a path out of the directory.
      const font = fontsDir && /^fonts\/[A-Za-z0-9._-]+\.ttf$/.test(name) ? { path: join(fontsDir, name.slice('fonts/'.length)), mimeType: 'font/ttf' } : null;
      const file = font ?? byName.get(name);
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      const { size } = await stat(file.path);
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
      const headers = { 'Content-Type': file.mimeType, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' };
      if (range && (range[1] || range[2])) {
        const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
        res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) });
        createReadStream(file.path, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, { ...headers, 'Content-Length': String(size) });
      createReadStream(file.path).pipe(res);
    })().catch(() => res.writeHead(500).end());
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const urls: Record<string, string> = {};
  for (const [assetId, name] of names) urls[assetId] = `http://127.0.0.1:${port}/${name}`;
  return {
    urls,
    ...(fontsDir ? { fontBase: `http://127.0.0.1:${port}/fonts` } : {}),
    close: () => new Promise<void>((ok) => {
      server.closeAllConnections();
      server.close(() => ok());
    }),
  };
}

export interface RemotionRenderOptions {
  timeline: Timeline;
  assets: Record<string, string>;
  fontBase?: string | undefined;
  outputLocation: string;
  format: 'mp4' | 'webm';
  quality: 'draft' | 'final';
  signal: AbortSignal;
  onProgress: (fraction: number) => void;
}

export async function renderWithRemotion(options: RemotionRenderOptions): Promise<void> {
  const browserExecutable = findExecutable();
  if (!browserExecutable) throw new Error('No Chromium was found for the render. Install one, or set BROWSER_EXECUTABLE_PATH.');
  const url = await serveUrl();
  const inputProps: Record<string, unknown> = { timeline: options.timeline, assets: options.assets, showPending: false, ...(options.fontBase ? { fontBase: options.fontBase } : {}) };
  const composition = await selectComposition({ serveUrl: url, id: COMPOSITION_ID, inputProps, browserExecutable, timeoutInMilliseconds: FRAME_TIMEOUT_MS });

  const cancel = makeCancelSignal();
  const onAbort = (): void => cancel.cancel();
  if (options.signal.aborted) cancel.cancel();
  else options.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await renderMedia({
      composition,
      serveUrl: url,
      codec: options.format === 'webm' ? 'vp9' : 'h264',
      crf: options.quality === 'final' ? (options.format === 'webm' ? 32 : 20) : (options.format === 'webm' ? 40 : 28),
      outputLocation: options.outputLocation,
      inputProps,
      overwrite: true,
      browserExecutable,
      // Two tabs: the VM has few cores, and the job's resource claim says two.
      concurrency: 2,
      // Remotion's 30 s default is per frame, and on nova's two ARM cores one
      // frame that seeks deep into a long clip took longer: the render hung at
      // "40%" for four minutes, failed, and the retry began again from zero.
      timeoutInMilliseconds: FRAME_TIMEOUT_MS,
      // A draft is for checking the cut, not for posting: half the size is a
      // quarter of the pixels Chromium paints and encodes per frame.
      scale: options.quality === 'draft' ? 0.5 : 1,
      cancelSignal: cancel.cancelSignal,
      onProgress: ({ progress }) => options.onProgress(progress),
    });
  } finally {
    options.signal.removeEventListener('abort', onAbort);
  }
}
