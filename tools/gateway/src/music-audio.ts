import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import type { StoredMedia } from '@homelab/gateway-providers';

/**
 * The Gemini app hands back a track as its player's MP4 - a visualiser video
 * with the song as its AAC audio - where the old web route gave an MP3. Every
 * consumer of a music node's `audio` (mixes, loops, the song collector) wants
 * a sound file, so the audio is lifted out into an MP3 here and that is the
 * track; the MP4 stays as the node's `video`.
 */
export function needsAudioExtraction(media: Pick<StoredMedia, 'mimeType' | 'filename'>): boolean {
  return media.mimeType.startsWith('video/') || /\.mp4$/i.test(media.filename);
}

/** ffmpeg's arguments for "this file's audio, as an MP3, nothing else". */
export function extractAudioArgs(input: string, output: string): string[] {
  return ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-vn', '-map', '0:a:0', '-c:a', 'libmp3lame', '-q:a', '2', output];
}

async function ffmpegPath(): Promise<string> {
  if (process.env['FFMPEG_PATH']) return process.env['FFMPEG_PATH'];
  const module = (await import('ffmpeg-static')) as unknown as { default: string | null };
  if (!module.default) throw new ToolTransientError('No ffmpeg binary for lifting the track out of the Gemini app video.');
  return module.default;
}

export async function audioFromVideo(ctx: ToolContext, media: StoredMedia, metadata: Record<string, unknown>): Promise<StoredMedia> {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-track-'));
  try {
    const input = join(dir, 'track.mp4');
    const output = join(dir, 'track.mp3');
    const opened = await ctx.readArtifact(media.artifactId);
    await pipeline(opened.stream, createWriteStream(input));
    const { execa } = await import('execa');
    await execa(await ffmpegPath(), extractAudioArgs(input, output), { cancelSignal: ctx.signal, timeout: 300_000 });
    const filename = media.filename.replace(/\.[^.]+$/, '') + '.mp3';
    const stored = await ctx.saveArtifact(createReadStream(output), {
      filename,
      kind: 'AUDIO',
      mimeType: 'audio/mpeg',
      metadata: { ...metadata, extractedFrom: media.artifactId },
    });
    return {
      type: 'file',
      artifactId: stored.id,
      filename: stored.filename,
      mimeType: stored.mimeType,
      size: stored.bytes ?? (await stat(output)).size,
      previewable: true,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
