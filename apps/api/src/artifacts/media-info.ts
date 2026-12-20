/**
 * Pure readers for what ffmpeg says about a file — the editor's probe and
 * waveform (docs/editor.md). Kept apart from the service so they are tested
 * against output captured from the ffmpeg the lab ships, not against docs.
 */

/**
 * Peak magnitudes (0–1) of signed 16-bit mono PCM, one per `samplesPerPeak`
 * samples — what a timeline clip draws as its waveform.
 */
export function peaksOf(pcm: Buffer, samplesPerPeak: number): number[] {
  const samples = Math.floor(pcm.length / 2);
  const peaks: number[] = [];
  for (let start = 0; start < samples; start += samplesPerPeak) {
    const end = Math.min(samples, start + samplesPerPeak);
    let max = 0;
    for (let i = start; i < end; i += 1) {
      const v = Math.abs(pcm.readInt16LE(i * 2));
      if (v > max) max = v;
    }
    peaks.push(Math.round((max / 32768) * 1000) / 1000);
  }
  return peaks;
}
