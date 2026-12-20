import type { ParticlePreset } from '@homelab/shared';

/**
 * Particles drawn over a still, frame by frame, in plain Node.
 *
 * The operator's call (2026-10-04): every Short but LittHam is a still with an
 * animated particle effect that suits its theme, so Flow is spent on one
 * channel only. Remotion could draw this, but it runs a Chromium per render
 * and nova has two cores beside the gateway's browsers; this writes an RGB
 * buffer per frame and pipes it into ffmpeg, which blends it over the
 * breathing still with `screen` (`args.ts`, `particles`).
 *
 * **Every path is periodic over the clip**, so the clip loops without a seam:
 * a falling particle wraps a whole number of times, a sway and a twinkle run a
 * whole number of cycles. That is what lets a ten-second loop sit under a
 * four-minute song (`fitToAudio`) with no visible restart.
 *
 * Pure and seeded: the same preset, size and seed draw the same frames, which
 * is what the tests hold it to.
 */

export interface ParticleLook {
  /** Particles on a 360×640 frame; scaled with the frame's area. */
  count: number;
  /** Radius range, as a fraction of the frame's shorter side. */
  size: [number, number];
  /** Whole screen-heights travelled per loop: negative rises, 0 stays put. */
  wraps: [number, number];
  /** Horizontal sway, as a fraction of the width. */
  sway: number;
  /** Whole sway cycles per loop. */
  swayCycles: [number, number];
  /** 0 = steady, 1 = fully twinkling. */
  twinkle: number;
  /** Peak brightness, 0–1. */
  brightness: number;
  /** Height over width of each sprite; above 1 is a streak. */
  stretch: number;
  /** How much of the radius is a hard core rather than glow, 0–1. */
  core: number;
  /** A wide soft glow around each particle, as a multiple of its radius; 0 for none. */
  halo: number;
  colours: Array<[number, number, number]>;
}

export const PARTICLE_LOOKS: Record<ParticlePreset, ParticleLook> = {
  sparkles: { count: 55, size: [0.008, 0.02], wraps: [0, 0], sway: 0.01, swayCycles: [1, 2], twinkle: 1, brightness: 1, stretch: 1, core: 0.35, halo: 3.5, colours: [[255, 250, 220], [255, 230, 160], [220, 240, 255]] },
  snow: { count: 80, size: [0.008, 0.022], wraps: [1, 2], sway: 0.03, swayCycles: [1, 3], twinkle: 0.1, brightness: 0.95, stretch: 1, core: 0.55, halo: 1.8, colours: [[255, 255, 255], [230, 240, 255]] },
  fireflies: { count: 30, size: [0.009, 0.018], wraps: [0, 0], sway: 0.06, swayCycles: [1, 2], twinkle: 0.9, brightness: 1, stretch: 1, core: 0.35, halo: 4, colours: [[210, 255, 120], [255, 230, 110]] },
  bubbles: { count: 24, size: [0.02, 0.05], wraps: [-1, -1], sway: 0.025, swayCycles: [1, 3], twinkle: 0.15, brightness: 0.55, stretch: 1, core: 0.85, halo: 0, colours: [[200, 235, 255], [230, 250, 255]] },
  petals: { count: 26, size: [0.016, 0.03], wraps: [1, 1], sway: 0.07, swayCycles: [1, 2], twinkle: 0.1, brightness: 0.9, stretch: 0.6, core: 0.7, halo: 0, colours: [[255, 170, 200], [255, 200, 220], [255, 140, 180]] },
  embers: { count: 45, size: [0.006, 0.014], wraps: [-1, -2], sway: 0.03, swayCycles: [2, 4], twinkle: 0.7, brightness: 1, stretch: 1.3, core: 0.4, halo: 3, colours: [[255, 150, 40], [255, 100, 20], [255, 200, 80]] },
  leaves: { count: 16, size: [0.022, 0.036], wraps: [1, 1], sway: 0.09, swayCycles: [1, 2], twinkle: 0, brightness: 0.85, stretch: 0.6, core: 0.75, halo: 0, colours: [[230, 140, 40], [200, 90, 30], [240, 190, 60]] },
  rain: { count: 100, size: [0.0025, 0.004], wraps: [4, 6], sway: 0.002, swayCycles: [1, 1], twinkle: 0, brightness: 0.6, stretch: 12, core: 0.6, halo: 0, colours: [[200, 215, 235]] },
  stars: { count: 90, size: [0.004, 0.01], wraps: [0, 0], sway: 0, swayCycles: [1, 1], twinkle: 0.8, brightness: 1, stretch: 1, core: 0.4, halo: 3, colours: [[255, 255, 255], [210, 225, 255], [255, 240, 210]] },
  bokeh: { count: 22, size: [0.03, 0.07], wraps: [0, 0], sway: 0.04, swayCycles: [1, 1], twinkle: 0.35, brightness: 0.35, stretch: 1, core: 0.85, halo: 0, colours: [[255, 210, 150], [255, 170, 120], [180, 200, 255], [255, 240, 200]] },
};

interface Particle {
  x: number;
  y: number;
  radius: number;
  wraps: number;
  sway: number;
  swayCycles: number;
  twinkleCycles: number;
  phase: number;
  brightness: number;
  colour: [number, number, number];
}

export interface ParticleField {
  width: number;
  height: number;
  frames: number;
  look: ParticleLook;
  particles: Particle[];
}

/** mulberry32 — small, seeded, and the same on every machine. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const between = (next: () => number, [low, high]: [number, number]) => low + (high - low) * next();
const wholeBetween = (next: () => number, [low, high]: [number, number]) =>
  Math.round(low + (high - low) * next());

/** Lays out one loop's particles. `frames` is the loop length. */
export function particleField(preset: ParticlePreset, width: number, height: number, frames: number, seed = 1): ParticleField {
  const look = PARTICLE_LOOKS[preset];
  const next = random(seed);
  const count = Math.max(1, Math.round((look.count * width * height) / (360 * 640)));
  const shorter = Math.min(width, height);
  const particles = Array.from({ length: count }, () => ({
    x: next(),
    y: next(),
    radius: Math.max(0.6, between(next, look.size) * shorter),
    wraps: wholeBetween(next, look.wraps),
    sway: look.sway * (0.4 + 0.6 * next()),
    swayCycles: wholeBetween(next, look.swayCycles),
    // At least one cycle, so a twinkling particle does change within the loop.
    twinkleCycles: 1 + Math.floor(next() * 3),
    phase: next(),
    brightness: look.brightness * (0.55 + 0.45 * next()),
    colour: look.colours[Math.floor(next() * look.colours.length)]!,
  }));
  return { width, height, frames, look, particles };
}

const wrap = (value: number) => value - Math.floor(value);

/**
 * One frame, as packed RGB on black. Frame `frames` is frame 0 again, by
 * construction — every motion is a whole number of cycles over the loop.
 */
export function renderParticleFrame(field: ParticleField, index: number, into?: Buffer): Buffer {
  const { width, height, frames, look } = field;
  const pixels = into ?? Buffer.alloc(width * height * 3);
  pixels.fill(0);
  // Not reduced modulo the loop: the motion itself must come back round,
  // which is what the tests check by drawing frame `frames`.
  const t = index / frames;
  const TAU = Math.PI * 2;

  for (const particle of field.particles) {
    const y = wrap(particle.y + particle.wraps * t) * height;
    const x = (wrap(particle.x) + particle.sway * Math.sin(TAU * (particle.swayCycles * t + particle.phase))) * width;
    const flicker = 1 - look.twinkle * (0.5 - 0.5 * Math.sin(TAU * (particle.twinkleCycles * t + particle.phase)));
    const alpha = particle.brightness * flicker;
    if (alpha <= 0.01) continue;
    // The halo first and faint, the particle over it: what makes a firefly
    // read as light on a phone screen rather than as a speck.
    if (look.halo > 0) {
      const r = particle.radius * look.halo;
      drawGlow(pixels, width, height, x, y, r, r * look.stretch, 0, alpha * 0.28, particle.colour);
    }
    drawGlow(pixels, width, height, x, y, particle.radius, particle.radius * look.stretch, look.core, alpha, particle.colour);
    // A particle crossing the top or bottom edge is drawn on both sides, so
    // the wrap is never a pop.
    if (particle.wraps !== 0) {
      const ry = particle.radius * look.stretch;
      if (y < ry) drawGlow(pixels, width, height, x, y + height, particle.radius, ry, look.core, alpha, particle.colour);
      if (y > height - ry) drawGlow(pixels, width, height, x, y - height, particle.radius, ry, look.core, alpha, particle.colour);
    }
  }
  return pixels;
}

/** A soft round (or stretched) spot, added and clamped. */
function drawGlow(
  pixels: Buffer,
  width: number,
  height: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  core: number,
  alpha: number,
  [r, g, b]: [number, number, number],
): void {
  const x0 = Math.max(0, Math.floor(cx - rx - 1));
  const x1 = Math.min(width - 1, Math.ceil(cx + rx + 1));
  const y0 = Math.max(0, Math.floor(cy - ry - 1));
  const y1 = Math.min(height - 1, Math.ceil(cy + ry + 1));
  for (let py = y0; py <= y1; py++) {
    const dy = (py + 0.5 - cy) / ry;
    for (let px = x0; px <= x1; px++) {
      const dx = (px + 0.5 - cx) / rx;
      const distance = Math.sqrt(dx * dx + dy * dy);
      if (distance >= 1) continue;
      // Flat inside the core, then a smooth fall to nothing at the rim.
      const edge = distance <= core ? 1 : 1 - (distance - core) / (1 - core);
      const strength = alpha * edge * edge;
      const at = (py * width + px) * 3;
      pixels[at] = Math.min(255, pixels[at]! + r * strength);
      pixels[at + 1] = Math.min(255, pixels[at + 1]! + g * strength);
      pixels[at + 2] = Math.min(255, pixels[at + 2]! + b * strength);
    }
  }
}

/** Every frame of one loop, reusing one buffer per frame handed out. */
export function* particleFrames(field: ParticleField): Generator<Buffer> {
  for (let index = 0; index < field.frames; index++) yield renderParticleFrame(field, index);
}

/** The particle layer's size: a third of the output, which ffmpeg scales up — particles are soft anyway. */
export function particleLayerSize(aspect: '9:16' | '16:9'): { width: number; height: number } {
  return aspect === '16:9' ? { width: 640, height: 360 } : { width: 360, height: 640 };
}
