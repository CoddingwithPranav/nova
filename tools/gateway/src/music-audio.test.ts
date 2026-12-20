import { createReadStream, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { audioFromVideo, extractAudioArgs, needsAudioExtraction } from './music-audio.js';

describe('a track handed back as the Gemini app player video', () => {
  it('is recognised by its type or its name', () => {
    expect(needsAudioExtraction({ mimeType: 'video/mp4', filename: 'x.mp4' })).toBe(true);
    expect(needsAudioExtraction({ mimeType: 'application/octet-stream', filename: 'x.MP4' })).toBe(true);
    expect(needsAudioExtraction({ mimeType: 'audio/mpeg', filename: 'x.mp3' })).toBe(false);
  });

  it('keeps only the first audio stream, as an MP3', () => {
    const args = extractAudioArgs('in.mp4', 'out.mp3');
    expect(args).toEqual(expect.arrayContaining(['-vn', '-map', '0:a:0', '-c:a', 'libmp3lame']));
    expect(args.indexOf('-i')).toBeLessThan(args.indexOf('out.mp3'));
  });

  // A captured track from the Gemini app (2026-10-19), when one is on disk.
  const capturedDir = process.env['GEMINI_APP_TRACK_DIR'];
  const captured = capturedDir && existsSync(capturedDir) ? readdirSync(capturedDir).find((name) => name.endsWith('.mp4')) : undefined;
  it.runIf(Boolean(captured))('lifts a real captured track into an MP3', async () => {
    const saved: Buffer[] = [];
    const ctx = {
      signal: new AbortController().signal,
      readArtifact: vi.fn(async () => ({ stream: createReadStream(`${capturedDir}/${captured}`) })),
      saveArtifact: vi.fn(async (data: Readable, options: { filename: string; mimeType: string }) => {
        for await (const chunk of data) saved.push(chunk as Buffer);
        return { id: 'mp3-1', filename: options.filename, kind: 'AUDIO', mimeType: options.mimeType, bytes: Buffer.concat(saved).length };
      }),
    };
    const out = await audioFromVideo(ctx as never, { type: 'file', artifactId: 'mp4-1', filename: 'track.mp4', mimeType: 'video/mp4', size: 1, previewable: true }, {});
    expect(out).toMatchObject({ artifactId: 'mp3-1', filename: 'track.mp3', mimeType: 'audio/mpeg' });
    const bytes = Buffer.concat(saved);
    expect(bytes.length).toBeGreaterThan(500_000);
    writeFileSync(`${capturedDir}/extracted.mp3`, bytes);
  }, 120_000);
});
