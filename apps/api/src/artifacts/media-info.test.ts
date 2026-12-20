import { describe, expect, it } from 'vitest';
import { parseProbe } from '@homelab/shared';
import { peaksOf } from './media-info.js';

// Captured from the lab's ffmpeg-static 5.3.0 (`ffmpeg -hide_banner -i <file>`).
const MP4 = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 't.mp4':
  Metadata:
    major_brand     : isom
  Duration: 00:00:03.00, start: 0.000000, bitrate: 2845 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1280x720 [SAR 1:1 DAR 16:9], 2765 kb/s, 24 fps, 24 tbr, 12288 tbn (default)
      Metadata:
        handler_name    : VideoHandler
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp, 69 kb/s (default)
At least one output file must be specified`;

const MP3 = `  Duration: 00:00:02.04, start: 0.025057, bitrate: 64 kb/s
  Stream #0:0: Audio: mp3 (mp3float), 44100 Hz, mono, fltp, 64 kb/s
At least one output file must be specified`;

const PNG = `  Duration: N/A, bitrate: N/A
  Stream #0:0: Video: png, rgb24(pc, gbr/unknown/unknown), 64x48 [SAR 1:1 DAR 4:3], 25 fps, 25 tbr, 25 tbn
At least one output file must be specified`;

describe('parseProbe', () => {
  it('reads a video with sound', () => {
    expect(parseProbe(MP4)).toEqual({ durationSeconds: 3, width: 1280, height: 720, fps: 24, hasVideo: true, hasAudio: true });
  });

  it('reads audio alone', () => {
    expect(parseProbe(MP3)).toEqual({ durationSeconds: 2.04, width: null, height: null, fps: null, hasVideo: false, hasAudio: true });
  });

  it('reads a still with no duration', () => {
    expect(parseProbe(PNG)).toMatchObject({ durationSeconds: null, width: 64, height: 48, hasVideo: true, hasAudio: false });
  });

  it('swaps the size of a rotated phone clip', () => {
    const rotated = MP4.replace('(default)\n      Metadata:', '(default)\n      Side data:\n        displaymatrix: rotation of -90.00 degrees\n      Metadata:');
    expect(parseProbe(rotated)).toMatchObject({ width: 720, height: 1280 });
  });
});

describe('peaksOf', () => {
  it('takes the loudest sample of each window', () => {
    const pcm = Buffer.alloc(8);
    pcm.writeInt16LE(100, 0);
    pcm.writeInt16LE(-16384, 2);
    pcm.writeInt16LE(0, 4);
    pcm.writeInt16LE(32767, 6);
    expect(peaksOf(pcm, 2)).toEqual([0.5, 1]);
  });
});
