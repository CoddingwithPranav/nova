import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineTool, ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';

/**
 * Downloads one Instagram Reel's video bytes, for `ideas.reel-inspire` to
 * learn its structure from — never for the lab to repost it.
 *
 * Instagram's CDN needs real extraction (session/signed params); a plain
 * `ctx.http` GET will not get past it, and nothing in this lab drives a
 * browser for a single read like this. yt-dlp is a known extractor, run as
 * a subprocess — the one place in this lab that reaches an external host
 * without `ctx.http`'s SSRF guard, so the hostname allowlist below is the
 * substitute boundary: only Instagram's own domains are ever handed to it,
 * checked before the process ever starts.
 */

const ALLOWED_HOSTS = /^(www\.|m\.)?instagram\.com$/i;
/** Generous for a Reel; a guard against someone pasting a feature-length video by mistake. */
const MAX_DURATION_SECONDS = 180;
const MAX_FILESIZE = '200M';
const DOWNLOAD_TIMEOUT_MS = 3 * 60_000;

export function checkedUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolPermanentError(`"${raw.slice(0, 80)}" is not a URL.`, undefined, { remediation: 'Paste the Reel\'s full https:// link.' });
  }
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.test(url.hostname)) {
    throw new ToolPermanentError(`Only an instagram.com link is accepted — "${url.hostname}" is not one.`, undefined, {
      remediation: 'Paste the Reel\'s own instagram.com/reel/... link, not a shortener or another site.',
    });
  }
  return url.toString();
}

/**
 * The Reel's own length, read without downloading it — `ideas.service.ts`
 * calls this before building `importFromReel`'s graph, since the graph's
 * scene count (reel-to-automation's duration-matching decision: round to
 * the nearest 10s, 2–6 scenes) has to be fixed at graph-build time, before
 * the `inspire` node that reads the real frames has even run. Best-effort —
 * `null` on any failure, so a bad probe falls back to the lab's ordinary
 * fixed scene count rather than failing the import outright.
 */
export async function probeReelDuration(rawUrl: string): Promise<number | null> {
  try {
    const url = checkedUrl(rawUrl);
    const ytdlpModule = (await import('yt-dlp-exec')).default as unknown as {
      (url: string, flags?: Record<string, unknown>): Promise<unknown>;
    };
    const probe = (await ytdlpModule(url, { dumpSingleJson: true, skipDownload: true, noPlaylist: true })) as ReelMetadata;
    if (typeof probe.duration === 'number' && probe.duration > 0) return probe.duration;
    // Instagram's metadata carries no length (nova, 2026-10-24: every reel
    // probed null and every import fell back to four scenes); the video's own
    // header does, read from its direct URL without downloading it.
    const direct = videoUrlOf(probe);
    if (!direct) return null;
    const { execa } = await import('execa');
    const { stderr } = await execa('ffmpeg', ['-hide_banner', '-i', direct], { reject: false, timeout: 30_000 });
    return bannerSeconds(String(stderr));
  } catch {
    return null;
  }
}

interface ReelMetadata {
  duration?: number;
  url?: string;
  vcodec?: string;
  requested_formats?: Array<{ url?: string; vcodec?: string }>;
  requested_downloads?: Array<{ url?: string; vcodec?: string }>;
}

/** The URL of the stream with the picture in it, from yt-dlp's answer. */
export function videoUrlOf(probe: ReelMetadata): string | null {
  const streams = [...(probe.requested_formats ?? []), ...(probe.requested_downloads ?? []), probe];
  const video = streams.find((stream) => stream.url && stream.vcodec && stream.vcodec !== 'none') ?? streams.find((stream) => stream.url);
  return video?.url ?? null;
}

/** The `Duration:` ffmpeg prints for an input, in seconds. */
export function bannerSeconds(stderr: string): number | null {
  const match = /Duration: (\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(stderr);
  if (!match) return null;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return seconds > 0 ? seconds : null;
}

const inputSchema = z.object({
  url: z.string().trim().min(1).max(2000).describe("The Reel's instagram.com link."),
});

const outputSchema = z.object({
  video: z.object({
    type: z.literal('file'),
    artifactId: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
    previewable: z.boolean(),
  }),
  durationSeconds: z.number().nullable(),
  sourceUrl: z.string(),
});

interface Probe {
  duration?: number;
  title?: string;
  ext?: string;
}

async function importUrl(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const url = checkedUrl(input.url);
  // Imported as the default export rather than destructuring `create`: this
  // is a CJS module (`module.exports = <callable with .exec attached>`),
  // and the default export is always that whole object under Node's
  // CJS/ESM interop, regardless of whether a bundler's static analysis
  // picked up the named exports it also assigns.
  const ytdlpModule = (await import('yt-dlp-exec')).default as unknown as {
    (url: string, flags?: Record<string, unknown>): Promise<unknown>;
    exec(url: string, flags?: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
  };

  await ctx.reportProgress(5, 'Reading the Reel');
  let probe: Probe;
  try {
    probe = (await ytdlpModule(url, {
      dumpSingleJson: true,
      skipDownload: true,
      noPlaylist: true,
    })) as Probe;
  } catch (cause) {
    throw new ToolTransientError(`Could not read that Reel (${(cause as Error).message.slice(0, 200)}).`, undefined, {
      remediation: 'Check the link still works in a browser, then retry.',
    });
  }

  if (typeof probe.duration === 'number' && probe.duration > MAX_DURATION_SECONDS) {
    throw new ToolPermanentError(
      `That Reel is ${Math.round(probe.duration)}s — longer than the ${MAX_DURATION_SECONDS}s this import accepts.`,
      undefined,
      { remediation: 'This is for learning a short Reel\'s structure, not importing long-form video.' },
    );
  }

  const workspace = await mkdtemp(join(tmpdir(), 'homelab-reel-'));
  try {
    await ctx.reportProgress(20, 'Downloading');
    try {
      await ytdlpModule.exec(
        url,
        {
          output: join(workspace, 'reel.%(ext)s'),
          format: 'mp4/best[ext=mp4]/best',
          maxFilesize: MAX_FILESIZE,
          noPlaylist: true,
        },
        { timeout: DOWNLOAD_TIMEOUT_MS, cancelSignal: ctx.signal },
      );
    } catch (cause) {
      throw new ToolTransientError(`The download did not finish (${(cause as Error).message.slice(0, 200)}).`, undefined, {
        remediation: 'A retry usually resolves a one-off network hiccup.',
      });
    }

    const [downloaded] = await readdir(workspace);
    if (!downloaded) {
      throw new ToolTransientError('yt-dlp reported success but left no file behind.', undefined, { remediation: 'Retry.' });
    }
    const path = join(workspace, downloaded);
    const size = (await stat(path)).size;
    const ext = downloaded.split('.').pop() ?? 'mp4';
    const mimeType = ext === 'webm' ? 'video/webm' : ext === 'mov' ? 'video/quicktime' : 'video/mp4';

    await ctx.reportProgress(80, 'Storing');
    const stored = await ctx.saveArtifact(createReadStream(path), {
      filename: `reel.${ext}`,
      kind: 'VIDEO',
      mimeType,
      maxBytes: 250 * 1024 * 1024,
    });

    await ctx.reportProgress(100, 'Done');
    return toolResult(
      {
        video: {
          type: 'file' as const,
          artifactId: stored.id,
          filename: stored.filename,
          mimeType: stored.mimeType,
          size: stored.bytes,
          previewable: true,
        },
        durationSeconds: typeof probe.duration === 'number' ? probe.duration : null,
        sourceUrl: url,
      },
      { metrics: { bytesOut: size } },
    );
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const mediaImportUrlTool = defineTool({
  id: 'media.import-url',
  name: 'Import from URL',
  version: '1.0.0',
  description: "Downloads one Instagram Reel's video for Reel Inspiration to learn its structure from. Never reposts it — the download is intermediate only.",
  category: 'media',
  inputSchema,
  outputSchema,
  timeoutMs: 5 * 60_000,
  retry: { attempts: 2, backoffMs: 15_000 },
  idempotent: false,
  node: { icon: 'Download' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => importUrl(input, ctx),
});
