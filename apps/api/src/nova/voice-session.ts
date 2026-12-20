import { Logger } from '@nestjs/common';
import {
  type NovaSaveAnswer,
  type NovaTurn,
  isShutdownCommand,
  speechLanguageOf,
  voiceInSchema,
  wakeWordOf,
  VOICE_STANDBY_AFTER_MS,
  type NovaEvent,
  type VoiceIn,
  type VoiceOut,
  type VoiceSettings,
} from '@homelab/shared';
import { SETTLE_AFTER_MS, SentenceStream, speakable } from '@homelab/voice';

/**
 * One spoken conversation with the phone.
 *
 * Nova speaks and hears only on the phone (ADR 0040): the phone transcribes
 * the operator itself and sends the words as `heard`, and turns each `say`
 * frame into speech itself. What is left here is the part that belongs to the
 * conversation rather than to audio — running the turn, cutting the reply into
 * sentences the phone can start speaking before the model has finished, the
 * shutdown phrase, standby and the wake word, and the reports Nova volunteers.
 *
 * Deliberately transport-free: it is handed a `send` for frames and knows
 * nothing about WebSockets, so the timing rules are tested without a socket.
 */

/**
 * Events that begin something the operator waits on — a tool, a card. What she
 * said before one is spoken now, whether or not its sentence has "ended"; any
 * other event (a recall, a thought) can land mid-sentence and must not cut it.
 */
const ANNOUNCES = new Set<NovaEvent['type']>(['tool_start', 'confirm', 'choose', 'fields', 'save']);

export interface VoiceSessionDeps {
  /** The existing Nova turn generator, unchanged. */
  run(conversationId: string, content: string, position?: NovaTurn['position']): AsyncGenerator<NovaEvent>;
  answer(conversationId: string, callId: string, approved: boolean): void;
  /** Which tool was picked off a choose-a-tool card. */
  choose(conversationId: string, callId: string, toolId: string | null): void;
  /** The picks off a fields card; null is Cancel. */
  answerFields(conversationId: string, callId: string, values: Record<string, string> | null): void;
  /** The save card's answer; null discards the draft. */
  answerSave?(conversationId: string, callId: string, save: NovaSaveAnswer | null): void;
  /** Stops the conversation's running turn at once. */
  stop?(conversationId: string): void;
  /**
   * Hears the conversation's unprompted turns — a follow-up reporting that a
   * render finished. Only the *speech* is sent from here: the phone renders the
   * follow-up from its own events stream, and relaying the events down this
   * socket too would draw every word twice.
   */
  subscribe?(conversationId: string, listener: (event: NovaEvent) => void): () => void;
  settings(): Promise<VoiceSettings>;
  send(frame: VoiceOut): void;
  close(reason: string): void;
  now?: () => number;
}

export class VoiceSession {
  private readonly log = new Logger('VoiceSession');
  private readonly now: () => number;

  /** The device position the phone shared at `hello`, passed with every turn. */
  private position: NovaTurn['position'];
  private conversationId: string | null = null;
  private settings: VoiceSettings | null = null;

  /** Aborts the turn: the agent loop, and everything still to be said. */
  private turn: AbortController | null = null;
  private closed = false;

  /**
   * When she last spoke with someone. Older than `VOICE_STANDBY_AFTER_MS` and
   * she is on standby: she hears everything and acts only on her name.
   */
  private lastExchangeAt = 0;
  private standby = false;
  private standbyTimer: ReturnType<typeof setTimeout> | null = null;

  /** The follow-up subscription for the current conversation. */
  private unsubscribe: (() => void) | null = null;
  /** A follow-up being spoken: its sentences and its stop. */
  private report: { sentences: SentenceStream; controller: AbortController; quiet: ReturnType<typeof setTimeout> | null } | null = null;

  constructor(private readonly deps: VoiceSessionDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** A JSON control frame. Anything malformed is answered, never thrown. */
  async handleFrame(raw: string): Promise<void> {
    let frame: VoiceIn;
    try {
      frame = voiceInSchema.parse(JSON.parse(raw));
    } catch {
      this.deps.send({ type: 'error', message: 'That was not a voice frame this server understands', code: null });
      return;
    }

    switch (frame.type) {
      case 'hello':
        this.conversationId = frame.conversationId;
        this.unsubscribe?.();
        this.unsubscribe =
          this.deps.subscribe?.(frame.conversationId, (event) => this.relayFollowUp(event)) ?? null;
        this.position = frame.position;
        this.settings = await this.deps.settings();
        this.deps.send({ type: 'ready', conversationId: frame.conversationId, language: this.settings.language });
        // Turning voice on is talking to her: she starts awake.
        this.exchanged();
        return;

      case 'heard':
        await this.heard(frame.text.trim());
        return;

      case 'text':
        this.exchanged();
        await this.speakTurn(frame.content);
        return;

      case 'confirm':
        if (this.conversationId) this.deps.answer(this.conversationId, frame.callId, frame.approved);
        return;

      case 'choose':
        if (this.conversationId) this.deps.choose(this.conversationId, frame.callId, frame.toolId);
        return;

      case 'fields':
        if (this.conversationId) this.deps.answerFields(this.conversationId, frame.callId, frame.values);
        return;

      case 'save':
        if (this.conversationId) this.deps.answerSave?.(this.conversationId, frame.callId, frame.save);
        return;

      case 'stop':
        this.interrupt('stop');
        return;

      case 'ping':
        this.deps.send({ type: 'pong' });
        return;
    }
  }

  /** What the phone heard: an utterance, and if it was addressed to her, a turn. */
  private async heard(said: string): Promise<void> {
    if (!this.conversationId || this.closed) return;
    // Read alongside the echo rather than after it: it is a database read that
    // would otherwise sit between the words and the model.
    const settings = this.deps.settings();
    settings.catch(() => undefined);

    // Silence, or room tone the recogniser made words of. Answering it would
    // be a reply to nobody.
    if (!said) return;
    this.deps.send({ type: 'transcript', text: said, final: true, language: 'en' });

    // "Nova, shut down": the microphone goes off, and no turn runs — turning
    // voice off must not cost a model call or depend on a model agreeing.
    if (isShutdownCommand(said)) {
      this.interrupt('shutdown command');
      this.deps.send({ type: 'shutdown' });
      return;
    }

    const known = await settings.catch(() => undefined);
    if (known) this.settings = known;

    let text = said;
    // On standby she acts only on her name. What was heard without it is
    // handed back greyed, not answered: the television is not a question.
    if (this.onStandby()) {
      const { woke, rest } = wakeWordOf(said);
      if (!woke) {
        this.deps.send({ type: 'standby', on: true, ignored: said });
        return;
      }
      this.exchanged();
      if (!rest) {
        // Her name alone is not a question: handed back like a set-aside
        // utterance (so the client drops its live turn and reopens the mic),
        // with `on: false` — she is awake now, and answers that she is.
        this.deps.send({ type: 'standby', on: false, ignored: said });
        this.acknowledge();
        return;
      }
      text = rest;
    }

    this.exchanged();
    await this.speakTurn(text, known);
  }

  /**
   * Stop everything: the agent loop (stopped directly, because aborting only
   * this session's controller took effect at the loop's next event, which
   * during a tool call is late), the report being spoken, and every sentence
   * not yet sent. The phone flushes what it already has itself.
   */
  private interrupt(reason: string): void {
    // Logged, because a turn stopped with no trace is indistinguishable from
    // one the model abandoned.
    if (this.turn || this.report) this.log.log(`Nova stopped mid-reply on ${this.conversationId}: ${reason}`);
    this.report?.controller.abort();
    this.report = null;
    if (this.turn && this.conversationId) this.deps.stop?.(this.conversationId);
    this.turn?.abort();
    this.turn = null;
  }

  /** Whether she is waiting for her name. */
  private onStandby(): boolean {
    if (this.settings?.wakeWord === false) return false;
    if (this.turn || this.report) return false;
    return this.now() - this.lastExchangeAt > VOICE_STANDBY_AFTER_MS;
  }

  /**
   * Something passed between her and the operator: she is awake, and the
   * standby clock restarts. When it runs out with nothing said, the client is
   * told, so the orb and the label can show she is waiting for her name.
   */
  private exchanged(): void {
    this.lastExchangeAt = this.now();
    if (this.standby) {
      this.standby = false;
      this.deps.send({ type: 'standby', on: false });
    }
    if (this.standbyTimer) clearTimeout(this.standbyTimer);
    this.standbyTimer = setTimeout(() => this.checkStandby(), VOICE_STANDBY_AFTER_MS + 50);
    this.standbyTimer.unref?.();
  }

  private checkStandby(): void {
    this.standbyTimer = null;
    if (this.closed || this.standby) return;
    // Mid-turn or mid-report the clock restarts when it ends.
    if (this.turn || this.report) return;
    if (!this.onStandby()) return;
    this.standby = true;
    this.deps.send({ type: 'standby', on: true });
  }

  /** "Nova." — she answers that she is listening, and does nothing else. */
  private acknowledge(): void {
    if (this.settings?.speak === false) return;
    this.say('Yes?');
  }

  /**
   * One turn: run the agent, forward its events, and hand the phone its words
   * a sentence at a time. The sentence is the unit of speech because it is the
   * smallest piece that can be spoken naturally before the model has finished.
   */
  private async speakTurn(content: string, known?: VoiceSettings): Promise<void> {
    if (!this.conversationId) return;

    this.turn?.abort();
    const controller = new AbortController();
    this.turn = controller;

    const sentences = new SentenceStream({ opening: true });
    // A reply's last sentence has no space after it to end it, so it would
    // wait for the whole turn — persistence included — before she said it.
    // When the stream goes quiet on a finished sentence, it is said then.
    let quiet: ReturnType<typeof setTimeout> | null = null;
    const hush = () => {
      if (quiet) clearTimeout(quiet);
      quiet = null;
    };
    const listen = () => {
      hush();
      if (!sentences.pending) return;
      quiet = setTimeout(() => {
        quiet = null;
        if (controller.signal.aborted || this.turn !== controller || !settings.speak) return;
        for (const sentence of sentences.settle()) this.say(sentence);
      }, SETTLE_AFTER_MS);
    };
    // Read per turn, not once per socket: switching speech off mid-conversation
    // should hold from the next answer.
    const settings = (this.settings = known ?? (await this.deps.settings()));

    try {
      for await (const event of this.deps.run(this.conversationId, content, this.position)) {
        if (controller.signal.aborted) break;
        // Whatever she said before an action is spoken *before* it: "Checking
        // the weather." arrives with no space after it — the tool call comes
        // next — so it sat in the buffer until the whole turn had finished and
        // was heard after the results it announced.
        if (ANNOUNCES.has(event.type) && settings.speak) {
          hush();
          for (const sentence of sentences.flush()) this.say(sentence);
        }
        this.deps.send(event);
        if (event.type === 'delta' && settings.speak) {
          for (const sentence of sentences.push(event.text)) this.say(sentence);
          listen();
        }
      }
      hush();
      if (!controller.signal.aborted && settings.speak) {
        for (const sentence of sentences.flush()) this.say(sentence);
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        this.log.warn(`Turn failed: ${(cause as Error).message}`);
        this.deps.send({ type: 'error', message: (cause as Error).message, code: null });
      }
    } finally {
      hush();
      if (this.turn === controller) this.turn = null;
      sentences.reset();
      // Her answer is an exchange too: the quiet that sends her to standby
      // starts when she stops talking, not when she was asked.
      if (!this.closed) this.exchanged();
    }
  }

  /**
   * One sentence for the phone, cleaned for speaking (no markdown, no raw
   * ids) and tagged with the language its script calls for: a reply can switch
   * from English to Hindi and back, and the sentence decides the voice.
   */
  private say(sentence: string): void {
    const spoken = speakable(sentence);
    if (!spoken || this.closed) return;
    this.deps.send({ type: 'say', text: spoken, language: speechLanguageOf(spoken) });
  }

  dispose(): void {
    this.closed = true;
    if (this.standbyTimer) clearTimeout(this.standbyTimer);
    this.standbyTimer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.interrupt('socket closed');
  }

  /**
   * Speaks a follow-up as it streams, a sentence at a time. The server already
   * made it wait for any turn the operator had in flight, so this never talks
   * over an answer; Stop lands in `interrupt`, which ends this too.
   */
  private relayFollowUp(event: NovaEvent): void {
    if (this.closed) return;
    if (event.type === 'start' || !this.report) {
      if (this.report?.quiet) clearTimeout(this.report.quiet);
      this.report?.controller.abort();
      this.report = { sentences: new SentenceStream({ opening: true }), controller: new AbortController(), quiet: null };
    }
    const report = this.report;
    const speak = (sentences: string[]) => {
      if (report.controller.signal.aborted || this.settings?.speak === false) return;
      for (const sentence of sentences) this.say(sentence);
    };
    // The same quiet-stream rule as a turn's: a finished sentence is said
    // when nothing follows it, not when the follow-up ends.
    if (report.quiet) clearTimeout(report.quiet);
    report.quiet = null;

    if (event.type === 'delta') {
      speak(report.sentences.push(event.text));
      if (report.sentences.pending) {
        report.quiet = setTimeout(() => {
          report.quiet = null;
          speak(report.sentences.settle());
        }, SETTLE_AFTER_MS);
      }
    } else if (ANNOUNCES.has(event.type)) speak(report.sentences.flush());
    if (event.type === 'done' || event.type === 'error') {
      if (event.type === 'done' && event.status === 'complete') {
        this.log.debug(`Follow-up on ${this.conversationId} finished; speaking it`);
        speak(report.sentences.flush());
        // She just spoke to the operator: a reply to it needs no name.
        this.exchanged();
      }
      if (this.report === report) this.report = null;
    }
  }
}
