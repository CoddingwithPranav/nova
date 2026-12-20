'use client';

import { useEffect, useRef } from 'react';

/**
 * The welcome's music, composed in the browser rather than shipped: a soft
 * ambient pad (detuned oscillators under a slowly breathing low-pass, into a
 * generated reverb) that moves to a new chord with each step, and a glassy
 * chime as the step changes. Nothing is downloaded and nothing is licensed.
 *
 * Browsers start audio only after a click on the same page, so the tour plays
 * on the sign-in page itself, straight after Sign in, with an audio context
 * created inside that click (`primeWelcomeAudio`). Opened any other way it
 * begins at the tour's first key or click; without Web Audio it is silent.
 */

/** One chord per step, in a dreamy minor colour: Am9, Fmaj7, Cmaj9, G6, Dm9, Am(add9). */
const CHORDS: number[][] = [
  [45, 52, 55, 59, 60],
  [41, 48, 52, 57, 64],
  [48, 55, 59, 62, 64],
  [43, 50, 52, 59, 62],
  [50, 53, 57, 60, 64],
  [45, 52, 57, 59, 64],
];

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

interface Voice {
  gain: GainNode;
  oscillators: OscillatorNode[];
}

/** An audio context made inside a click, waiting for the tour to use it. */
let primed: AudioContext | null = null;

/**
 * Call from a click handler (Sign in): a context created and resumed inside
 * the gesture is allowed to play in every browser, where one created later,
 * after an await, is not everywhere.
 */
export function primeWelcomeAudio(): void {
  try {
    primed ??= new AudioContext();
    void primed.resume().catch(() => undefined);
  } catch {
    primed = null;
  }
}

class AmbientEngine {
  private readonly ctx: AudioContext;
  private readonly master: GainNode;
  private readonly bus: GainNode;
  private readonly filter: BiquadFilterNode;
  private readonly lfo: OscillatorNode;
  private current: Voice | null = null;

  constructor() {
    this.ctx = primed ?? new AudioContext();
    primed = null;
    this.master = this.ctx.createGain();
    this.master.gain.value = 0;
    this.master.connect(this.ctx.destination);

    // A generated hall: decaying noise in both ears, about four seconds long.
    const reverb = this.ctx.createConvolver();
    reverb.buffer = this.impulse(4);
    const wet = this.ctx.createGain();
    wet.gain.value = 0.55;
    reverb.connect(wet).connect(this.master);
    const dry = this.ctx.createGain();
    dry.gain.value = 0.45;
    dry.connect(this.master);

    // The pad's colour, breathing slowly.
    this.filter = this.ctx.createBiquadFilter();
    this.filter.type = 'lowpass';
    this.filter.frequency.value = 900;
    this.filter.Q.value = 0.6;
    this.lfo = this.ctx.createOscillator();
    this.lfo.frequency.value = 0.07;
    const depth = this.ctx.createGain();
    depth.gain.value = 420;
    this.lfo.connect(depth).connect(this.filter.frequency);
    this.lfo.start();

    this.bus = this.ctx.createGain();
    this.bus.gain.value = 1;
    this.bus.connect(this.filter);
    this.filter.connect(dry);
    this.filter.connect(reverb);
  }

  async start(volume: number): Promise<void> {
    if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => undefined);
    this.setVolume(volume, 2.5);
  }

  /** Whether the browser is letting it play yet. */
  get playing(): boolean {
    return this.ctx.state === 'running';
  }

  setVolume(volume: number, seconds = 0.6): void {
    const now = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setValueAtTime(this.master.gain.value, now);
    this.master.gain.linearRampToValueAtTime(volume, now + seconds);
  }

  /** Crossfades to a step's chord and rings the chime. */
  play(step: number): void {
    const now = this.ctx.currentTime;
    const notes = CHORDS[step % CHORDS.length]!;

    const old = this.current;
    if (old) {
      old.gain.gain.cancelScheduledValues(now);
      old.gain.gain.setValueAtTime(old.gain.gain.value, now);
      old.gain.gain.linearRampToValueAtTime(0, now + 2.4);
      for (const oscillator of old.oscillators) oscillator.stop(now + 2.6);
    }

    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    gain.gain.linearRampToValueAtTime(0.16, now + 2.2);
    gain.connect(this.bus);
    const oscillators: OscillatorNode[] = [];
    notes.forEach((note, index) => {
      for (const detune of [-7, 7]) {
        const oscillator = this.ctx.createOscillator();
        oscillator.type = index === 0 ? 'sine' : 'triangle';
        oscillator.frequency.value = hz(note);
        oscillator.detune.value = detune;
        const level = this.ctx.createGain();
        level.gain.value = index === 0 ? 0.9 : 0.42;
        oscillator.connect(level).connect(gain);
        oscillator.start(now);
        oscillators.push(oscillator);
      }
    });
    this.current = { gain, oscillators };

    this.chime(hz((notes.at(-1) ?? 64) + 12), now + 0.05);
  }

  private chime(frequency: number, at: number): void {
    for (const [multiple, level] of [
      [1, 0.09],
      [2.01, 0.03],
    ] as const) {
      const oscillator = this.ctx.createOscillator();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency * multiple;
      const gain = this.ctx.createGain();
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(level, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 2.2);
      // The chime skips the pad's filter: it should sparkle, not glow.
      oscillator.connect(gain).connect(this.master);
      oscillator.start(at);
      oscillator.stop(at + 2.3);
    }
  }

  private impulse(seconds: number): AudioBuffer {
    const length = Math.floor(this.ctx.sampleRate * seconds);
    const buffer = this.ctx.createBuffer(2, length, this.ctx.sampleRate);
    for (let channel = 0; channel < 2; channel += 1) {
      const data = buffer.getChannelData(channel);
      for (let i = 0; i < length; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 2.6;
    }
    return buffer;
  }

  /** Fades out, then lets go of the hardware. */
  close(): void {
    this.setVolume(0, 0.8);
    window.setTimeout(() => {
      this.lfo.stop();
      void this.ctx.close().catch(() => undefined);
    }, 900);
  }
}

/** Plays the welcome's music for a step while `on`; quiet and gone when off or unmounted. */
export function useWelcomeMusic(step: number, on: boolean): void {
  const engine = useRef<AmbientEngine | null>(null);

  useEffect(() => {
    if (!on) return;
    let created: AmbientEngine;
    try {
      created = new AmbientEngine();
    } catch {
      return; // No Web Audio: the tour is silent.
    }
    engine.current = created;
    void created.start(0.5);
    // Sign-in reloads the page, which takes the browser's permission to play
    // with it; the first key or click in the tour gives it back.
    const unlock = () => {
      if (!created.playing) void created.start(0.5);
    };
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
      created.close();
      engine.current = null;
    };
  }, [on]);

  useEffect(() => {
    engine.current?.play(step);
  }, [step, on]);
}
