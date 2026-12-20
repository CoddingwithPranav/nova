import { z } from 'zod';
import { novaSaveAnswerSchema } from './nova.js';
import type { NovaEvent } from './nova.js';

/**
 * The voice protocol — what a client speaks to hold a spoken conversation
 * with Nova.
 *
 * **Nova speaks and hears only on the phone** (ADR 0040). The phone runs the
 * synthesiser and the recogniser itself (sherpa-onnx, `apps/mobile`), so this
 * socket carries **text only**: the operator's words arrive as `heard`, and
 * Nova's reply leaves as `say` frames, one sentence each, already cleaned for
 * speaking and tagged with the language its script calls for. No audio
 * crosses it in either direction, and nothing here depends on a cloud or on
 * the lab's own speech containers.
 *
 * The turn events are `NovaEvent`, reused verbatim rather than re-declared, so
 * a spoken turn and a typed turn produce exactly the same stream and the
 * transcript renders one way. A second event vocabulary for voice would be a
 * second place a turn is described, which is the mistake ADR 0008 names.
 */

/**
 * "Nova, shut down" — the spoken way to turn the microphone off.
 *
 * Matched on the transcript, before any turn is run: switching voice off must
 * not cost a model call, and must not depend on a model agreeing to do it.
 * Lenient about how Whisper spells the name and the verb, strict that it is
 * the whole utterance, so "tell Nova to shut down the render" is still a
 * question.
 */
export function isShutdownCommand(text: string): boolean {
  const said = text
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return new RegExp(
    `^(hey |ok |okay )?${NAME} (shut ?down|shut off|turn off|go to sleep|stop listening|sleep)( now| please)?$`,
  ).test(said);
}

/**
 * How Whisper spells her name — `tiny.en` heard "Hi, Noah" for "Hi, Nova" on
 * nova — shared by the shutdown command and the wake word.
 */
const NAME = '(?:nova|noah|nover|novah|no va|nowa|nava|noba|नोवा|नुवा|नोवाह|नोबा|नवा)';

/**
 * Whether an utterance is addressed to Nova, and what it asks once her name
 * is taken off.
 *
 * The wake word is her name at the start — optionally after "hey"/"ok"/"hi" —
 * or on its own. "Nova" alone wakes her with nothing to do (`rest` empty);
 * "Nova, what's the weather" wakes her and asks. A name in the middle of a
 * sentence ("tell Nova later") is not a wake: background talk that happens to
 * mention her is exactly what the standby exists to ignore.
 */
export function wakeWordOf(text: string): { woke: boolean; rest: string } {
  const spoken = text.trim();
  // A lookahead, not `\\b`: JavaScript's word boundary knows only ASCII, and
  // Groq writes her name in Devanagari (नुवा) when the sentence is Hindi.
  const match = new RegExp(
    `^\\s*(?:(?:hey|hi|ok|okay|hello|नमस्ते|हे)[\\s,]+)?${NAME}(?=$|[\\s,.!?:;।-])[\\s,.!?:;।-]*`,
    'iu',
  ).exec(spoken);
  if (!match) return { woke: false, rest: spoken };
  return { woke: true, rest: spoken.slice(match[0].length).trim() };
}

/**
 * How long after the last exchange Nova stops acting on whatever she hears and
 * waits for her name. Long enough for a conversation's natural pauses, short
 * enough that the television in the next room is not a question.
 */
export const VOICE_STANDBY_AFTER_MS = 20_000;

/** Ping cadence. Cloudflare closes an idle tunnel at 100 s; this stays well inside it. */
export const VOICE_PING_INTERVAL_MS = 30_000;

/**
 * The languages Nova *speaks*. Both are real: a question typed in Hindi is
 * answered in Hindi and spoken by a Hindi voice.
 */
export const VOICE_LANGUAGES = ['en', 'hi'] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

/**
 * The languages Nova *hears* — English alone, and that is a measurement rather
 * than a preference.
 *
 * Whisper needs `large-v3-turbo` before Hindi transcription is worth acting on:
 * `base` returned "länder rock door" for "रेंडर रोक दो" and once answered in
 * Urdu script, and `small` called YouTube "युट्टुप". Turbo gets it right and
 * takes 8-10 s per utterance on nova's two cores — and only falls to 5 s given
 * eight times the cores, because it is decode-bound, not core-bound. There is
 * no CPU arrangement of it that is a conversation.
 *
 * So Hindi is typed, not spoken, until there is hardware that can hear it. The
 * transcription request pins `en` explicitly rather than auto-detecting:
 * detection on a short English command is what produced the Urdu, and a
 * mis-detected language fails far worse than a fixed one.
 */
export const VOICE_INPUT_LANGUAGES = ['en'] as const;
export type VoiceInputLanguage = (typeof VOICE_INPUT_LANGUAGES)[number];

export const voiceInSchema = z.discriminatedUnion('type', [
  /** Always first. Until this is acknowledged, nothing else is acted on. */
  z.object({
    type: z.literal('hello'),
    conversationId: z.string(),
    /** Overrides the lab setting for this socket only. */
    language: z.enum(VOICE_INPUT_LANGUAGES).optional(),
    /** Where the device is, when the operator let the phone share it — see `novaTurnSchema`. */
    position: z
      .object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        accuracy: z.number().min(0).optional(),
      })
      .optional(),
  }),

  /**
   * What the operator said, transcribed on the phone. Unlike `text` it goes
   * through everything an utterance does — the shutdown phrase, standby and
   * the wake word — because it *was* spoken.
   */
  z.object({ type: z.literal('heard'), text: z.string().max(8000) }),

  /** A typed turn on the same socket, so the composer and the microphone are one path. */
  z.object({ type: z.literal('text'), content: z.string().min(1).max(8000) }),

  /** Answer an open authority gate. The turn is blocked until this arrives. */
  z.object({ type: z.literal('confirm'), callId: z.string(), approved: z.boolean() }),

  /**
   * Answer an open choose-a-tool gate. `toolId` null means none of them — which
   * declines, the same as an unanswered gate eventually does.
   */
  z.object({ type: z.literal('choose'), callId: z.string(), toolId: z.string().nullable() }),

  /** Answer an open save card. `save` null discards the draft. */
  z.object({
    type: z.literal('save'),
    callId: z.string(),
    save: novaSaveAnswerSchema.nullable(),
  }),

  /** Answer an open fields gate. `values` null is Cancel. */
  z.object({
    type: z.literal('fields'),
    callId: z.string(),
    values: z.record(z.string(), z.string()).nullable(),
  }),

  /** Abandon the turn, and say nothing further. */
  z.object({ type: z.literal('stop') }),

  z.object({ type: z.literal('ping') }),
]);
export type VoiceIn = z.infer<typeof voiceInSchema>;

/**
 * Server to client.
 *
 * A plain union rather than a Zod schema, and deliberately: these frames are
 * *produced* here, so parsing them back would only validate this file against
 * itself. `VoiceIn` is the one that is validated, because it arrives from
 * outside. The asymmetry is the trust boundary, written down.
 */
export type VoiceOut =
  /** The socket is live. */
  | { type: 'ready'; conversationId: string; language: VoiceInputLanguage }
  /** What the operator said, echoed back once the server has taken it as a turn. */
  | { type: 'transcript'; text: string; final: boolean; language: string | null }
  /**
   * One sentence for the phone to speak, cleaned for speaking, with the
   * language its script calls for — a reply can switch from English to Hindi
   * and back, and it is the sentence that decides which voice pronounces it.
   */
  | { type: 'say'; text: string; language: VoiceLanguage }
  /** The turn itself — identical to what the SSE route emits. */
  | NovaEvent
  /** "Nova, shut down" was heard: the client turns its microphone off. */
  | { type: 'shutdown' }
  /**
   * Standby changed: `on` means she is waiting for her name and will act on
   * nothing else. `ignored` carries an utterance that is *not a turn* — heard
   * on standby without her name (`on: true`), or her name alone, which wakes
   * her (`on: false`). No `done` follows either, so a client drops the live
   * turn the transcript opened and opens its microphone again.
   */
  | { type: 'standby'; on: boolean; ignored?: string }
  | { type: 'pong' };

/**
 * The English voices Nova can speak in — ten, picked by ear from Piper's
 * catalogue for clarity and range. Every one is baked into the `piper` image
 * (`docker/Dockerfile.piper` reads this list's ids), so choosing one never
 * waits on a download. `high` voices sound better and synthesise about three
 * times slower, which on Piper is still far faster than speech plays.
 */
export const NOVA_VOICES = [
  { id: 'en_GB-alan-medium', label: 'Alan', description: 'British, calm and measured', gender: 'male' },
  { id: 'en_GB-northern_english_male-medium', label: 'Northern', description: 'British, warm northern English', gender: 'male' },
  { id: 'en_US-ryan-high', label: 'Ryan', description: 'American, crisp and clear', gender: 'male' },
  { id: 'en_US-joe-medium', label: 'Joe', description: 'American, relaxed', gender: 'male' },
  { id: 'en_US-hfc_male-medium', label: 'Hayden', description: 'American, deep', gender: 'male' },
  { id: 'en_US-norman-medium', label: 'Norman', description: 'American, mature', gender: 'male' },
  { id: 'en_US-lessac-high', label: 'Lessac', description: 'American, bright and precise', gender: 'female' },
  { id: 'en_GB-cori-high', label: 'Cori', description: 'British, polished', gender: 'female' },
  { id: 'en_GB-jenny_dioco-medium', label: 'Jenny', description: 'British, friendly', gender: 'female' },
  { id: 'en_US-amy-medium', label: 'Amy', description: 'American, conversational', gender: 'female' },
] as const;

export type NovaVoice = (typeof NOVA_VOICES)[number];

/** Google's prebuilt voices, verified 2026-09-13 against the speech guide. */
export const GEMINI_TTS_VOICES: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'Zephyr', label: 'Zephyr — bright' },
  { value: 'Puck', label: 'Puck — upbeat' },
  { value: 'Charon', label: 'Charon — informative' },
  { value: 'Kore', label: 'Kore — firm' },
  { value: 'Fenrir', label: 'Fenrir — excitable' },
  { value: 'Leda', label: 'Leda — youthful' },
  { value: 'Orus', label: 'Orus — firm' },
  { value: 'Aoede', label: 'Aoede — breezy' },
  { value: 'Callirrhoe', label: 'Callirrhoe — easy-going' },
  { value: 'Autonoe', label: 'Autonoe — bright' },
  { value: 'Enceladus', label: 'Enceladus — breathy' },
  { value: 'Iapetus', label: 'Iapetus — clear' },
  { value: 'Umbriel', label: 'Umbriel — easy-going' },
  { value: 'Algieba', label: 'Algieba — smooth' },
  { value: 'Despina', label: 'Despina — smooth' },
  { value: 'Erinome', label: 'Erinome — clear' },
  { value: 'Algenib', label: 'Algenib — gravelly' },
  { value: 'Rasalgethi', label: 'Rasalgethi — informative' },
  { value: 'Laomedeia', label: 'Laomedeia — upbeat' },
  { value: 'Achernar', label: 'Achernar — soft' },
  { value: 'Alnilam', label: 'Alnilam — firm' },
  { value: 'Schedar', label: 'Schedar — even' },
  { value: 'Gacrux', label: 'Gacrux — mature' },
  { value: 'Pulcherrima', label: 'Pulcherrima — forward' },
  { value: 'Achird', label: 'Achird — friendly' },
  { value: 'Zubenelgenubi', label: 'Zubenelgenubi — casual' },
  { value: 'Vindemiatrix', label: 'Vindemiatrix — gentle' },
  { value: 'Sadachbia', label: 'Sadachbia — lively' },
  { value: 'Sadaltager', label: 'Sadaltager — knowledgeable' },
  { value: 'Sulafat', label: 'Sulafat — warm' },
];

export const GEMINI_TTS_DEFAULT_VOICE = 'Kore';

/**
 * The voice settings the server still reads, held as a `lab_setting`.
 *
 * Which voice speaks, and how she hears, is chosen **per phone** now
 * (`apps/mobile` → Settings → Voice), because that is where both run. Rows
 * written before ADR 0040 carry `engine`, `cloud`, `hearing`, `voices` and
 * `speed`; parsing drops them.
 */
export const voiceSettingsSchema = z.object({
  /** What the phone's recogniser hears. English alone, measured. */
  language: z.enum(VOICE_INPUT_LANGUAGES).default('en'),
  /** Speak replies at all. Off makes Nova a transcript that still listens. */
  speak: z.boolean().default(true),
  /** After a quiet spell she acts only on what starts with her name (`wakeWordOf`). */
  wakeWord: z.boolean().default(true),
});
export type VoiceSettings = z.infer<typeof voiceSettingsSchema>;

/**
 * Devanagari, as a script test rather than a language guess.
 *
 * `\p{Script=Devanagari}` rather than the `\u0900-\u097F` range: the block
 * contains combining marks, and a bare range in a character class can split a
 * grapheme into its parts. This is deliberately not a language detector — it
 * answers "which synthesiser can pronounce this", which is the only question
 * being asked, and it cannot be wrong about a script the way a statistical
 * detector can be wrong about a language.
 */
const DEVANAGARI = /\p{Script=Devanagari}/u;

/** The language a sentence should be spoken in, from the script it is written in. */
export function speechLanguageOf(text: string): VoiceLanguage {
  return DEVANAGARI.test(text) ? 'hi' : 'en';
}

/**
 * What the client's end of the socket is doing.
 *
 * Client-side states, but declared here beside the rest of the contract: the
 * dashboard has nowhere to put a test, and the one function below is the piece
 * that hid a bug for weeks.
 */
export const VOICE_STATUSES = [
  'idle',
  'connecting',
  'listening',
  'thinking',
  'speaking',
  'offline',
] as const;

export type VoiceStatus = (typeof VOICE_STATUSES)[number];

/**
 * What the microphone button says.
 *
 * It reports the **socket**, not the setting. Reading it off `voiceOn` alone is
 * what made a dead microphone say "Listening" on every fresh load: voice was
 * switched on, no conversation existed, the socket effect returned without
 * opening anything, and the only honest signal — that nothing was connected —
 * was the one thing the button did not show.
 *
 * `idle` while switched on is that exact state, and it is the reason this
 * function exists rather than a ternary at the call site.
 */
export function micLabel(voiceOn: boolean, status: VoiceStatus, standby = false): string {
  if (!voiceOn) return 'Voice off';
  if (standby && status === 'listening') return 'Say “Nova”';
  switch (status) {
    case 'connecting':
      return 'Connecting';
    case 'offline':
      return 'Voice offline';
    case 'speaking':
      return 'Speaking';
    case 'thinking':
      return 'Thinking';
    case 'listening':
      return 'Listening';
    case 'idle':
      // Switched on with no socket. Never "Listening" — nothing is.
      return 'Starting';
  }
}
