import { describe, expect, it } from 'vitest';
import { cropMisfit, ffmpegErrorDetail } from './ffmpeg.js';

describe('ffmpegErrorDetail', () => {
  it('skips the generic trailer and names the real cause (the lofi crop, nova 2026-10-20)', () => {
    const stderr = [
      'Input #0, mov,mp4, from clip.mp4:',
      '[vost#0:0/libx264 @ 0x2932b950] Task finished with error code: -22 (Invalid argument)',
      '[vost#0:0/libx264 @ 0x2932b950] Terminating thread with return code -22 (Invalid argument)',
      '[out#0/mp4 @ 0x29327cb0] Nothing was written into output file, because at least one of its streams received no packets.',
      'frame=    0 fps=0.0 q=0.0 Lsize=       0KiB time=N/A bitrate=N/A speed=N/A    ',
      'Conversion failed!',
    ].join('\n');
    expect(ffmpegErrorDetail(stderr)).toMatch(/Invalid argument/);
    expect(ffmpegErrorDetail(stderr)).not.toMatch(/^Conversion failed/);
  });

  it('keeps a plain last line, and says something when there is nothing', () => {
    expect(ffmpegErrorDetail('a\nUnknown encoder libfoo')).toBe('Unknown encoder libfoo');
    expect(ffmpegErrorDetail('')).toBe('ffmpeg failed');
  });
});

describe('cropMisfit', () => {
  it('names a box that does not fit the input', () => {
    expect(cropMisfit({ width: 1280, height: 720 }, { width: 608, height: 1080, x: 656, y: 0 })).toMatch(/608×1080 at 656,0.*1280×720/);
  });

  it('is null when the box fits, or the size is unknown', () => {
    expect(cropMisfit({ width: 1920, height: 1080 }, { width: 608, height: 1080, x: 656, y: 0 })).toBeNull();
    expect(cropMisfit({ width: null, height: null }, { width: 608, height: 1080, x: 656, y: 0 })).toBeNull();
  });
});
