import type { NovaEvent, NovaSaveAnswer, VoiceIn, VoiceOut, VoiceStatus } from '@homelab/shared';

import type { DeviceVoice } from '@/lib/voice/device';
import { splitOpening, type SpeechEngine } from '@/lib/voice/models';

/**
 * The voice client. Nova speaks and hears only on this phone (ADR 0040): the
 * native module's recogniser hears the operator and its synthesiser speaks her
 * reply, so the socket to the lab carries **text only** — `heard` up, `say`
 * down, and the turn's own events.
 *
 * Owns the socket and the mute rule, and hands the screen nothing but
 * `NovaEvent`s (the same ones a typed turn emits), a transcript, a status and
 * a level. Typed turns go over this socket too while voice is on, so locking
 * the phone mid-turn does not abort it the way a dropped SSE stream does.
 *
 * Audio and socket are injected so the rules — hello first, nothing heard
 * while Nova answers, a 700 ms echo tail — are tested without a phone.
 */

export interface VoiceAudio {
  startVoice(): boolean;
  stopVoice(): void;
  /** Drops everything the speaker holds, now. */
  playFlush(): void;
  onSpeaking(listener: (speaking: boolean) => void): () => void;
  onError(listener: (message: string) => void): () => void;
}

export interface VoiceSocket {
  binaryType: string;
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(payload: string | ArrayBuffer): void;
  close(): void;
}

export interface VoiceHandlers {
  onEvent(event: NovaEvent): void;
  onTranscript(text: string, final: boolean): void;
  onStatus(status: VoiceStatus): void;
  onLevel(level: number): void;
  onNotice(message: string): void;
  onShutdown(): void;
  /** Standby changed; `ignored` is what she heard and set aside while on it. */
  onStandby?(on: boolean, ignored?: string): void;
}

export interface VoiceOptions {
  url: string;
  token: string;
  conversationId: string;
  audio: VoiceAudio;
  /** The phone's own voice and ears. Loaded before the socket says hello. */
  device: DeviceVoice;
  createSocket: (url: string, token: string) => VoiceSocket;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const OPEN = 1;
const MAX_RETRIES = 5;
/**
 * How long the microphone stays shut after Nova's last sound. What leaks past
 * echo cancellation trails her voice by a room's reverberation — and through
 * earbuds, by the headset's own latency.
 */
export const ECHO_TAIL_MS = 700;

export class VoiceClient {
  private socket: VoiceSocket | null = null;
  private unsubscribe: Array<() => void> = [];
  private retries = 0;
  private closing = false;
  /** Nova's voice is playing now. */
  private speaking = false;
  /** A turn is in flight, from the question until its `done`. The mic is shut for all of it. */
  private replying = false;
  private muted = false;
  private unmuteTimer: unknown = null;
  private reconnectTimer: unknown = null;
  /** The engine the phone loaded; null until it has, and the socket waits for it. */
  private engine: Promise<SpeechEngine | null> = Promise.resolve(null);
  /**
   * Set by Stop until the next question. Sentences the server sent just
   * before it heard Stop are still on the wire; spoken on arrival, they made
   * Stop look broken — she carried on talking.
   */
  private stopped = false;
  /** Muted: she still hears and answers on screen, but says nothing aloud. */
  private speechMuted = false;
  /** The operator's microphone off: she hears nothing until it is on again. */
  private micMuted = false;
  /** The next `say` opens a reply — its first clause is spoken on its own, so she starts sooner. */
  private openingReply = true;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(
    private readonly options: VoiceOptions,
    private readonly handlers: VoiceHandlers,
  ) {
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** The phone's models, the microphone, then the socket. */
  start(): void {
    this.closing = false;
    this.retries = 0;
    const { audio, device } = this.options;
    // Loading the phone's models takes a moment; that is connecting, not idle.
    this.handlers.onStatus('connecting');
    if (!audio.startVoice()) {
      this.handlers.onNotice('Voice needs the Android app build — it is not available here.');
      this.handlers.onStatus('offline');
      return;
    }
    this.engine = device.prepare().then(
      (ready) => {
        if (!ready.speech || !ready.hearing) {
          this.handlers.onNotice('Nova’s voice is not on this phone yet — download it in Settings → Voice.');
          this.handlers.onStatus('offline');
          return null;
        }
        return ready.speech;
      },
      (cause: unknown) => {
        this.handlers.onNotice(cause instanceof Error ? cause.message : 'Nova’s voice could not be loaded.');
        this.handlers.onStatus('offline');
        return null;
      },
    );
    this.unsubscribe = [
      audio.onSpeaking((speaking) => {
        this.speaking = speaking;
        this.update();
      }),
      audio.onError((message) => {
        this.handlers.onNotice(message);
        this.handlers.onStatus('offline');
      }),
      device.onPartial((text) => {
        if (!this.muted) this.handlers.onTranscript(text, false);
      }),
      device.onFinal((text) => {
        if (this.muted || !text) return;
        this.stopped = false;
        this.sendFrame({ type: 'heard', text });
        // Shut the ears now rather than when the server's echo arrives.
        this.setReplying(true);
      }),
      device.onLevel((rms) => this.handlers.onLevel(this.muted ? 0 : Math.min(1, rms * 8))),
    ];
    void this.engine.then((engine) => {
      if (engine && !this.closing) this.connect();
    });
  }

  /** A typed turn, over the same socket, so there is one path in. */
  say(content: string): void {
    this.stopped = false;
    this.sendFrame({ type: 'text', content });
    this.setReplying(true);
  }

  answerConfirm(callId: string, approved: boolean): void {
    this.sendFrame({ type: 'confirm', callId, approved });
  }

  answerChoose(callId: string, toolId: string | null): void {
    this.sendFrame({ type: 'choose', callId, toolId });
  }

  answerFields(callId: string, values: Record<string, string> | null): void {
    this.sendFrame({ type: 'fields', callId, values });
  }

  answerSave(callId: string, save: NovaSaveAnswer | null): void {
    this.sendFrame({ type: 'save', callId, save });
  }

  /** Stop Nova: the server aborts the turn, and her voice stops mid-word. */
  stop(): void {
    this.sendFrame({ type: 'stop' });
    this.stopped = true;
    this.replying = false;
    this.silence();
    this.update();
  }

  /** Mute her voice (or unmute it). Muting also cuts off what she is saying now. */
  setSpeechMuted(muted: boolean): void {
    this.speechMuted = muted;
    if (muted) this.silence();
  }

  /** The microphone off (or on). Voice stays connected: typing and her replies still work. */
  setMicMuted(muted: boolean): void {
    this.micMuted = muted;
    this.update();
  }

  get busy(): boolean {
    return this.replying || this.speaking;
  }

  get connected(): boolean {
    return this.socket?.readyState === OPEN;
  }

  /** Close everything. The notification going away is the point. */
  dispose(): void {
    this.closing = true;
    if (this.reconnectTimer) this.clearTimer(this.reconnectTimer);
    if (this.unmuteTimer) this.clearTimer(this.unmuteTimer);
    this.unmuteTimer = null;
    this.replying = false;
    this.muted = false;
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
    this.options.audio.stopVoice();
    this.socket?.close();
    this.socket = null;
    this.handlers.onStatus('idle');
  }

  /** Everything queued or playing on the phone's speaker, gone. */
  private silence(): void {
    this.options.device.stopSpeaking();
    this.options.audio.playFlush();
  }

  /** Mute while Nova answers — nothing is heard at all, not even to interrupt her. */
  private update(): void {
    this.handlers.onStatus(
      !this.connected ? 'connecting' : this.speaking ? 'speaking' : this.replying ? 'thinking' : 'listening',
    );
    if (this.micMuted) {
      if (this.unmuteTimer) this.clearTimer(this.unmuteTimer);
      this.unmuteTimer = null;
      this.setMuted(true);
    } else if (this.busy) {
      if (this.unmuteTimer) this.clearTimer(this.unmuteTimer);
      this.unmuteTimer = null;
      this.setMuted(true);
    } else if (this.muted && !this.unmuteTimer) {
      this.unmuteTimer = this.setTimer(() => {
        this.unmuteTimer = null;
        if (!this.busy && !this.micMuted) this.setMuted(false);
      }, ECHO_TAIL_MS);
    }
  }

  private setMuted(muted: boolean): void {
    if (this.muted === muted) return;
    this.muted = muted;
    this.options.device.setListening(!muted);
  }

  private setReplying(replying: boolean): void {
    if (replying && !this.replying) this.openingReply = true;
    this.replying = replying;
    this.update();
  }

  private connect(): void {
    this.handlers.onStatus('connecting');
    const socket = this.options.createSocket(this.options.url, this.options.token);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;

    socket.onopen = () => {
      this.retries = 0;
      this.sendFrame({ type: 'hello', conversationId: this.options.conversationId });
      this.update();
    };

    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let frame: VoiceOut;
      try {
        frame = JSON.parse(event.data) as VoiceOut;
      } catch {
        return;
      }
      this.receive(frame);
    };

    socket.onclose = () => {
      if (this.closing) return;
      // No `done` will come for a turn on a dead socket; left set, the
      // microphone would stay shut after the reconnect.
      this.replying = false;
      this.silence();
      this.handlers.onStatus('offline');
      this.scheduleReconnect();
    };

    // `onclose` always follows, and it is the one that retries.
    socket.onerror = () => undefined;
  }

  private scheduleReconnect(): void {
    if (this.retries >= MAX_RETRIES) {
      this.handlers.onNotice('Voice is offline. Typing still works.');
      return;
    }
    const delay = Math.min(8000, 500 * 2 ** this.retries);
    this.retries += 1;
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      if (!this.closing) this.connect();
    }, delay);
  }

  private receive(frame: VoiceOut): void {
    switch (frame.type) {
      case 'ready':
      case 'pong':
        return;
      case 'say':
        if (this.stopped || this.speechMuted) return;
        for (const part of this.openingReply ? splitOpening(frame.text) : [frame.text]) {
          this.options.device.speak(part, frame.language);
        }
        this.openingReply = false;
        return;
      case 'transcript':
        this.handlers.onTranscript(frame.text, frame.final);
        if (frame.final && frame.text) this.setReplying(true);
        return;
      case 'shutdown':
        this.replying = false;
        this.silence();
        this.handlers.onShutdown();
        return;
      case 'standby':
        // An utterance set aside on standby gets no reply, so no `done`: the
        // microphone the transcript shut must open again here, or it stays shut.
        if (frame.ignored !== undefined) this.setReplying(false);
        this.handlers.onStandby?.(frame.on, frame.ignored);
        return;
      default:
        this.handlers.onEvent(frame);
        if (frame.type === 'done' || frame.type === 'error') this.setReplying(false);
        // A follow-up turn Nova started on her own: shut the mic for it too,
        // and let it be heard even after an earlier Stop.
        else if (frame.type === 'start') {
          if (!this.replying) this.stopped = false;
          this.setReplying(true);
        }
        return;
    }
  }

  private sendFrame(frame: VoiceIn): void {
    if (this.socket?.readyState !== OPEN) return;
    this.socket.send(JSON.stringify(frame));
  }
}
