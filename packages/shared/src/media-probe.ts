import type { MediaProbe } from './timeline.js';

/**
 * Reads `ffmpeg -i <file>`'s stderr. A still image reports `Duration: N/A`
 * and a fps of 25, so a stream-less duration is null and the caller decides.
 * A phone clip's display matrix rotation of ±90 swaps the displayed size.
 */
export function parseProbe(stderr: string): MediaProbe {
  const duration = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(stderr);
  const durationSeconds = duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : null;
  const video = /Stream #\d+:\d+[^\n]*?: Video: [^\n]*/.exec(stderr)?.[0] ?? null;
  const audio = /Stream #\d+:\d+[^\n]*?: Audio: /.test(stderr);
  let width: number | null = null;
  let height: number | null = null;
  let fps: number | null = null;
  if (video) {
    const size = /,\s*(\d{2,5})x(\d{2,5})[\s,[]/.exec(video);
    if (size) {
      width = Number(size[1]);
      height = Number(size[2]);
    }
    const rate = /,\s*(\d+(?:\.\d+)?)\s*fps/.exec(video);
    if (rate) fps = Number(rate[1]);
    const rotation = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(stderr);
    if (rotation && Math.abs(Math.round(Number(rotation[1]))) % 180 === 90 && width !== null && height !== null) {
      [width, height] = [height, width];
    }
  }
  return { durationSeconds, width, height, fps, hasVideo: video !== null, hasAudio: audio };
}
