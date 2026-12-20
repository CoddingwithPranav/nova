/**
 * The pure halves of `media.analyze` (docs/editor.md): readers for what
 * ffmpeg prints, and a beat tracker over decoded samples. Each is tested
 * against output captured from the ffmpeg-static the lab ships.
 */

export interface TimeRange {
  start: number;
  end: number;
}

/**
 * Silent stretches from `-af silencedetect` stderr. A `silence_start` with no
 * end runs to the end of the file.
 */
export function parseSilences(stderr: string, durationSeconds: number): TimeRange[] {
  const out: TimeRange[] = [];
  let open: number | null = null;
  for (const line of stderr.split('\n')) {
    const start = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (start) {
      open = Math.max(0, Number(start[1]));
      continue;
    }
    const end = /silence_end:\s*(\d+(?:\.\d+)?)/.exec(line);
    if (end && open !== null) {
      out.push({ start: open, end: Number(end[1]) });
      open = null;
    }
  }
  if (open !== null && durationSeconds > open) out.push({ start: open, end: durationSeconds });
  return out;
}

/**
 * What to keep once the silences go: the complement, with `padding` seconds
 * of air left at each cut so words are not clipped, and slivers shorter than
 * `minKeep` dropped.
 */
export function keepRanges(silences: readonly TimeRange[], durationSeconds: number, padding = 0.12, minKeep = 0.2): TimeRange[] {
  const keep: TimeRange[] = [];
  let cursor = 0;
  for (const s of [...silences].sort((a, b) => a.start - b.start)) {
    const end = Math.min(durationSeconds, s.start + padding);
    if (end - cursor >= minKeep) keep.push({ start: cursor, end });
    cursor = Math.max(cursor, s.end - padding);
  }
  if (durationSeconds - cursor >= minKeep) keep.push({ start: cursor, end: durationSeconds });
  return keep.map((r) => ({ start: round3(Math.max(0, r.start)), end: round3(r.end) }));
}

/** Cut times from `select='gt(scene,T)',showinfo` stderr: each shown frame's `pts_time`. */
export function parseSceneCuts(stderr: string): number[] {
  const out: number[] = [];
  for (const match of stderr.matchAll(/Parsed_showinfo[^\n]*?\bn:\s*\d+[^\n]*?pts_time:\s*(\d+(?:\.\d+)?)/g)) {
    out.push(round3(Number(match[1])));
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

// ---- Beats ----

const HOP = 512;
const WINDOW = 1024;
/** Where an onset sits relative to the frame whose flux spikes for it — measured on a click track. */
const ONSET_LAG_SECONDS = 0.023;

/** In-place radix-2 FFT magnitude of a real window. */
function magnitudes(frame: Float32Array): Float32Array {
  const n = frame.length;
  const re = Float32Array.from(frame);
  const im = new Float32Array(n);
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k += 1) {
        const wr = Math.cos(angle * k);
        const wi = Math.sin(angle * k);
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b]! * wr - im[b]! * wi;
        const ti = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
      }
    }
  }
  const out = new Float32Array(n / 2);
  for (let k = 0; k < n / 2; k += 1) out[k] = Math.hypot(re[k]!, im[k]!);
  return out;
}

/** Spectral-flux onset strength, one value per hop. */
export function onsetEnvelope(samples: Float32Array): Float32Array {
  const frames = Math.max(0, Math.floor((samples.length - WINDOW) / HOP) + 1);
  const env = new Float32Array(frames);
  const hann = new Float32Array(WINDOW);
  for (let i = 0; i < WINDOW; i += 1) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WINDOW - 1));
  let previous: Float32Array | null = null;
  const frame = new Float32Array(WINDOW);
  for (let f = 0; f < frames; f += 1) {
    const offset = f * HOP;
    for (let i = 0; i < WINDOW; i += 1) frame[i] = samples[offset + i]! * hann[i]!;
    const mag = magnitudes(frame);
    for (let k = 0; k < mag.length; k += 1) mag[k] = Math.log1p(mag[k]!);
    if (previous) {
      let flux = 0;
      for (let k = 0; k < mag.length; k += 1) {
        const d = mag[k]! - previous[k]!;
        if (d > 0) flux += d;
      }
      env[f] = flux;
    }
    previous = mag;
  }
  // Remove the slow trend so loud passages do not look like one long onset.
  const w = 16;
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f += 1) {
    let sum = 0;
    let n = 0;
    for (let j = Math.max(0, f - w); j <= Math.min(frames - 1, f + w); j += 1) {
      sum += env[j]!;
      n += 1;
    }
    out[f] = Math.max(0, env[f]! - sum / n);
  }
  return out;
}

export interface Beats {
  bpm: number;
  /** Seconds. */
  beats: number[];
}

/**
 * A steady beat grid for mono samples at `rate`: the tempo is the lag (70–180
 * BPM) whose autocorrelation of the onset envelope is strongest, the phase is
 * the offset whose grid collects the most onset energy. A grid rather than
 * every onset, because a cut should land on the pulse, not on every hi-hat.
 */
export function detectBeats(samples: Float32Array, rate: number): Beats {
  const env = onsetEnvelope(samples);
  const hopSeconds = HOP / rate;
  if (env.length < 8) return { bpm: 0, beats: [] };
  const minLag = Math.max(1, Math.floor(60 / 180 / hopSeconds));
  const maxLag = Math.min(env.length - 1, Math.ceil(60 / 70 / hopSeconds));
  const scores = new Float32Array(maxLag + 2);
  let bestLag = 0;
  let bestScore = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let score = 0;
    for (let i = lag; i < env.length; i += 1) score += env[i]! * env[i - lag]!;
    score /= env.length - lag;
    // A mild preference for tempi near 120, the usual resolution of an octave ambiguity.
    const bpm = 60 / (lag * hopSeconds);
    score *= Math.exp(-0.5 * Math.log2(bpm / 120) ** 2);
    scores[lag] = score;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  if (bestLag === 0 || bestScore <= 0) return { bpm: 0, beats: [] };
  // A whole-hop lag is ±1% off the true tempo, which drifts a beat per minute;
  // a parabola through the peak and its neighbours recovers the fraction.
  const l = scores[bestLag - 1] ?? 0;
  const r = scores[bestLag + 1] ?? 0;
  const denom = l - 2 * bestScore + r;
  const period = bestLag + (denom < 0 ? (0.5 * (l - r)) / denom : 0);

  let bestPhase = 0;
  let bestSum = -1;
  for (let phase = 0; phase < period; phase += 0.25) {
    let sum = 0;
    for (let t = phase; t < env.length; t += period) sum += env[Math.round(t)] ?? 0;
    if (sum > bestSum) {
      bestSum = sum;
      bestPhase = phase;
    }
  }
  // Each grid beat then settles on the strongest onset within a fifth of a
  // period of it, so a slightly wrong tempo cannot drift across a whole song.
  const reach = Math.max(1, Math.round(period / 5));
  const beats: number[] = [];
  for (let t = bestPhase; t < env.length; t += period) {
    const centre = Math.round(t);
    let peak = centre;
    for (let i = Math.max(0, centre - reach); i <= Math.min(env.length - 1, centre + reach); i += 1) {
      if (env[i]! > env[peak]!) peak = i;
    }
    beats.push(round3(Math.max(0, peak * hopSeconds + ONSET_LAG_SECONDS)));
  }
  return { bpm: Math.round((60 / (period * hopSeconds)) * 10) / 10, beats: [...new Set(beats)] };
}

/** Signed 16-bit little-endian mono PCM → floats. */
export function pcmToFloat(pcm: Buffer): Float32Array {
  const out = new Float32Array(Math.floor(pcm.length / 2));
  for (let i = 0; i < out.length; i += 1) out[i] = pcm.readInt16LE(i * 2) / 32768;
  return out;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
