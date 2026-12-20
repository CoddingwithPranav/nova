import { webVoiceModel, type WebVoiceModel } from '@homelab/shared';
import { read } from './model-store';

/**
 * The browser's voice engines, wrapped: sherpa-onnx in three workers
 * (`public/voice/*`), the microphone, and the speaker.
 *
 * Nothing here decides anything. Which models, when to listen, what to say —
 * that is `web-voice-provider.tsx`; this file only turns those decisions into
 * worker messages and audio.
 */

export const HEAR_RATE = 16_000;

type Message = { type: string; id?: number; message?: string; [key: string]: unknown };

/** One worker, with request/response by id and a stream of everything else. */
class Channel {
  private readonly worker: Worker;
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (value: Message) => void; reject: (error: Error) => void }>();
  private readonly listeners = new Set<(message: Message) => void>();

  constructor(url: string) {
    this.worker = new Worker(url);
    this.worker.onmessage = (event: MessageEvent<Message>) => {
      const message = event.data;
      const pending = message.id !== undefined ? this.waiting.get(message.id) : undefined;
      if (pending) {
        this.waiting.delete(message.id!);
        if (message.type === 'error') pending.reject(new Error(message.message ?? 'Voice engine error'));
        else pending.resolve(message);
        return;
      }
      for (const listener of this.listeners) listener(message);
    };
    this.worker.onerror = (event) => {
      const error = new Error(event.message || 'The voice engine failed to start');
      for (const pending of this.waiting.values()) pending.reject(error);
      this.waiting.clear();
      for (const listener of this.listeners) listener({ type: 'error', message: error.message });
    };
  }

  /** The next message of `type` (or an error), for one-off replies like `ready`. */
  once(type: string): Promise<Message> {
    return new Promise((resolve, reject) => {
      const listener = (message: Message) => {
        if (message.type === type) {
          this.listeners.delete(listener);
          resolve(message);
        } else if (message.type === 'error' && message.id === undefined) {
          this.listeners.delete(listener);
          reject(new Error(message.message ?? 'Voice engine error'));
        }
      };
      this.listeners.add(listener);
    });
  }

  request(message: Record<string, unknown>, transfer: Transferable[] = []): Promise<Message> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.worker.postMessage({ ...message, id }, transfer);
    });
  }

  post(message: Record<string, unknown>, transfer: Transferable[] = []): void {
    this.worker.postMessage(message, transfer);
  }

  listen(listener: (message: Message) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.worker.terminate();
    for (const pending of this.waiting.values()) pending.reject(new Error('Voice engine closed'));
    this.waiting.clear();
    this.listeners.clear();
  }
}

export interface Clip {
  samples: Float32Array;
  sampleRate: number;
  /** How long making it took. */
  ms: number;
}

/**
 * One loaded voice. A Piper voice speaks one language; Supertonic speaks
 * English and Hindi from one model, the language passed per sentence.
 */
export class Voice {
  private readonly channel = new Channel('/voice/tts-worker.js');

  private constructor(readonly model: WebVoiceModel) {}

  static async load(model: WebVoiceModel): Promise<Voice> {
    const voice = new Voice(model);
    try {
      const files = await read(model);
      const ready = voice.channel.once('ready');
      voice.channel.post(
        {
          type: 'load',
          kind: model.speaker ?? 'supertonic',
          files,
          model: model.speaker === 'piper' ? files.find((file) => file.name.endsWith('.onnx'))?.name : undefined,
        },
        files.map((file) => file.buffer),
      );
      await ready;
      return voice;
    } catch (error) {
      voice.close();
      throw error;
    }
  }

  async speak(
    input: { text: string; language: 'en' | 'hi'; sid: number; steps: number; speed: number },
    phonemizer: Phonemizer | null,
  ): Promise<Clip> {
    if (this.model.speaker === 'piper') {
      if (!phonemizer) throw new Error('Piper needs the phonemizer');
      const phonemes = await phonemizer.phonemize(input.text, this.model.espeak ?? 'en-us');
      if (!phonemes.length) return { samples: new Float32Array(0), sampleRate: 22_050, ms: 0 };
      const reply = await this.channel.request({ type: 'speak', phonemes, sid: 0, speed: input.speed });
      return reply as unknown as Clip;
    }
    const reply = await this.channel.request({
      type: 'speak',
      text: input.text,
      lang: input.language,
      sid: input.sid,
      steps: input.steps,
      speed: input.speed,
    });
    return reply as unknown as Clip;
  }

  close(): void {
    this.channel.close();
  }
}

/** espeak-ng, for Piper. One per page; it holds 18 MB of dictionaries. */
export class Phonemizer {
  private readonly channel = new Channel('/voice/phonemize-worker.js');
  readonly ready: Promise<unknown> = this.channel.once('ready');

  async phonemize(text: string, voice: string): Promise<number[][]> {
    await this.ready;
    const reply = await this.channel.request({ type: 'phonemize', text, voice });
    return (reply.sentences as number[][]) ?? [];
  }

  close(): void {
    this.channel.close();
  }
}

export interface HearingEvents {
  partial: (text: string) => void;
  heard: (text: string) => void;
  error: (message: string) => void;
}

/** The streaming recogniser. Feed it 16 kHz audio; it says what it heard. */
export class Ears {
  private readonly channel = new Channel('/voice/asr-worker.js');
  private stopListening: (() => void) | null = null;

  private constructor(readonly model: WebVoiceModel) {}

  static async load(model: WebVoiceModel, endSilence: number): Promise<Ears> {
    const ears = new Ears(model);
    try {
      const files = await read(model);
      const ready = ears.channel.once('ready');
      ears.channel.post({ type: 'load', files, endSilence }, files.map((file) => file.buffer));
      await ready;
      return ears;
    } catch (error) {
      ears.close();
      throw error;
    }
  }

  on(events: HearingEvents): void {
    this.stopListening?.();
    this.stopListening = this.channel.listen((message) => {
      if (message.type === 'partial') events.partial(String(message.text ?? ''));
      else if (message.type === 'heard') events.heard(String(message.text ?? ''));
      else if (message.type === 'error') events.error(String(message.message ?? 'Hearing failed'));
    });
  }

  feed(samples: Float32Array): void {
    this.channel.post({ type: 'audio', samples }, [samples.buffer]);
  }

  /** Drop what is half-heard — Nova's own voice, or the start of a turn that was cut. */
  reset(): void {
    this.channel.post({ type: 'reset' });
  }

  async transcribe(samples: Float32Array): Promise<{ text: string; seconds: number; ms: number }> {
    const reply = await this.channel.request({ type: 'transcribe', samples }, [samples.buffer]);
    return reply as unknown as { text: string; seconds: number; ms: number };
  }

  close(): void {
    this.stopListening?.();
    this.channel.close();
  }
}

/** Linear resampling — enough for speech going into a 16 kHz recogniser. */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const ratio = from / to;
  const length = Math.floor(samples.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const x = i * ratio;
    const j = Math.floor(x);
    const fraction = x - j;
    out[i] = samples[j]! * (1 - fraction) + (samples[j + 1] ?? 0) * fraction;
  }
  return out;
}

/**
 * The microphone, at 16 kHz. Echo cancellation is asked of the browser: Nova
 * speaks from the same machine, and without it she hears herself.
 */
export class Microphone {
  private constructor(
    private readonly context: AudioContext,
    private readonly stream: MediaStream,
    private readonly node: AudioWorkletNode,
  ) {}

  /**
   * `context` is made by the caller in the click itself: a context created
   * after the downloads and loading has outlived the click's user activation
   * and starts suspended — a microphone that hears nothing, with no error.
   */
  static async open(context: AudioContext, onAudio: (samples: Float32Array) => void): Promise<Microphone> {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser has no microphone access here (is the page on https?)');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    try {
      await context.audioWorklet.addModule('/voice/capture-worklet.js');
      const source = context.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(context, 'nova-capture');
      const rate = context.sampleRate;
      node.port.onmessage = (event: MessageEvent<Float32Array>) => onAudio(resample(event.data, rate, HEAR_RATE));
      source.connect(node);
      // A node nothing pulls is never processed; a silent path to the output
      // keeps the tap running without playing the microphone back.
      const mute = context.createGain();
      mute.gain.value = 0;
      node.connect(mute).connect(context.destination);
      if (context.state === 'suspended') await context.resume();
      return new Microphone(context, stream, node);
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      void context.close();
      throw error;
    }
  }

  close(): void {
    this.node.port.onmessage = null;
    this.node.disconnect();
    for (const track of this.stream.getTracks()) track.stop();
    void this.context.close();
  }
}

/** Plays clips back to back, and says when it has fallen quiet. */
export class Player {
  private readonly context = new AudioContext();
  private endsAt = 0;
  private readonly sources = new Set<AudioBufferSourceNode>();
  private quiet: (() => void) | null = null;

  /** Called when the last queued clip has finished. */
  onQuiet(listener: () => void): void {
    this.quiet = listener;
  }

  play(clip: Clip): void {
    if (!clip.samples.length) return;
    if (this.context.state === 'suspended') void this.context.resume();
    const buffer = this.context.createBuffer(1, clip.samples.length, clip.sampleRate);
    buffer.copyToChannel(new Float32Array(clip.samples), 0);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.context.destination);
    const start = Math.max(this.context.currentTime + 0.02, this.endsAt);
    source.start(start);
    this.endsAt = start + buffer.duration;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      if (!this.sources.size) this.quiet?.();
    };
  }

  /** Called inside a click, so the autoplay policy lets her speak later. */
  resume(): void {
    if (this.context.state === 'suspended') void this.context.resume();
  }

  get playing(): boolean {
    return this.sources.size > 0;
  }

  /** Barge-in or stop: silence now, and forget what was queued. */
  stop(): void {
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Not started yet.
      }
    }
    this.sources.clear();
    this.endsAt = 0;
  }

  close(): void {
    this.stop();
    void this.context.close();
  }
}

/** The sentence every measurement synthesises, then hears back. */
export const BENCHMARK_SENTENCE = 'Hello, I am Nova. The render finished, and the video is ready for your review.';

export interface Measured {
  speakRtf: number;
  hearRtf: number;
  heard: string;
}

/**
 * Times one sentence through the voice and back through the ears.
 * Each engine runs once beforehand, since a first call includes onnxruntime
 * warming its kernels and would make every machine look slow.
 */
export async function measure(
  voice: Voice,
  ears: Ears,
  phonemizer: Phonemizer | null,
  settings: { sid: number; steps: number },
): Promise<Measured> {
  const input = { text: BENCHMARK_SENTENCE, language: 'en' as const, sid: settings.sid, steps: settings.steps, speed: 1 };
  await voice.speak({ ...input, text: 'Ready.' }, phonemizer);
  const clip = await voice.speak(input, phonemizer);
  const seconds = clip.samples.length / clip.sampleRate;
  const audio = resample(clip.samples, clip.sampleRate, HEAR_RATE);
  await ears.transcribe(audio.slice(0, Math.min(audio.length, HEAR_RATE)));
  const heard = await ears.transcribe(resample(clip.samples, clip.sampleRate, HEAR_RATE));
  return {
    speakRtf: seconds > 0 ? clip.ms / 1000 / seconds : Infinity,
    hearRtf: heard.seconds > 0 ? heard.ms / 1000 / heard.seconds : Infinity,
    heard: heard.text,
  };
}

export function modelOrThrow(id: string): WebVoiceModel {
  const model = webVoiceModel(id);
  if (!model) throw new Error(`Unknown voice model ${id}`);
  return model;
}
