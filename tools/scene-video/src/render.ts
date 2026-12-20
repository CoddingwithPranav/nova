import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle } from '@remotion/bundler';
import { makeCancelSignal, renderMedia, selectComposition } from '@remotion/renderer';
import { findExecutable } from '@homelab/browser';
import type { VideoSpec } from '@homelab/antigravity';

/**
 * Renders the one trusted composition.
 *
 * Remotion compiles the composition at render time from TSX source, which is
 * why `remotion/` ships beside `dist/` rather than through `tsc`: the entry
 * point is resolved from this module's own location, exactly as the standalone
 * server did it. Bundling is memoised per process — it is the slow part, and
 * the source does not change between renders.
 *
 * **The browser is the lab's own.** `packages/browser` already knows where
 * Chromium is on this machine (`BROWSER_EXECUTABLE_PATH` first, then the
 * usual places). Left to itself Remotion downloads its own Chrome Headless
 * Shell on first render — ~150 MB, inside a job, with no warning — so the
 * executable is passed explicitly and a missing one is a clear failure rather
 * than a surprise download.
 */

const ENTRY_POINT = resolve(dirname(fileURLToPath(import.meta.url)), '../remotion/index.tsx');
const COMPOSITION_ID = 'SceneVideo';

let bundlePromise: Promise<string> | null = null;

function serveUrl(): Promise<string> {
  bundlePromise ??= bundle({ entryPoint: ENTRY_POINT }).catch((error: unknown) => {
    // A failed bundle must not poison every later render.
    bundlePromise = null;
    throw error;
  });
  return bundlePromise;
}

export interface RenderOptions {
  spec: VideoSpec;
  outputLocation: string;
  signal: AbortSignal;
  onProgress: (fraction: number) => void;
}

export async function renderSceneVideo(options: RenderOptions): Promise<void> {
  const browserExecutable = findExecutable();
  if (!browserExecutable) {
    throw new Error(
      'No Chromium was found for the render. Install one, or set BROWSER_EXECUTABLE_PATH.',
    );
  }

  const url = await serveUrl();
  // Remotion types `inputProps` as an index-signatured record; `VideoSpec`
  // is a closed shape by design. The spread makes it one without loosening
  // the type the rest of this file reasons about.
  const inputProps: Record<string, unknown> = { ...options.spec };
  const composition = await selectComposition({
    serveUrl: url,
    id: COMPOSITION_ID,
    inputProps,
    browserExecutable,
  });

  const cancel = makeCancelSignal();
  const onAbort = (): void => cancel.cancel();
  if (options.signal.aborted) {
    cancel.cancel();
  } else {
    options.signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    await renderMedia({
      composition,
      serveUrl: url,
      codec: 'h264',
      outputLocation: options.outputLocation,
      inputProps,
      overwrite: true,
      browserExecutable,
      cancelSignal: cancel.cancelSignal,
      onProgress: ({ progress }) => options.onProgress(progress),
    });
  } finally {
    options.signal.removeEventListener('abort', onAbort);
  }
}
