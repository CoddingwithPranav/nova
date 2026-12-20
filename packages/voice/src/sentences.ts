/**
 * A reply, split into speakable sentences as it is written.
 *
 * This is not an optimisation layered on top of a streaming TTS server. It is
 * what *creates* the streaming, and that was measured rather than assumed:
 * Kokoro only splits its own output at `TARGET_MIN_TOKENS` (175 by default), so
 * every reply short enough to be one turn of a conversation comes back as a
 * single chunk — first byte and last byte arrive together. Piper is the same
 * shape. Whatever the server, the sentence is the unit that can be spoken
 * before the model has finished thinking.
 *
 * Lifted from the browser `Speaker` this replaces, where it did the same job
 * against `speechSynthesis`. The rules are unchanged, because they were right:
 * a sentence ends at punctuation followed by space, or at a newline, and
 * anything shorter than a few characters stays buffered — speaking "Yes." as
 * its own utterance puts an audible seam between clauses.
 */

/** A sentence ends at punctuation followed by whitespace, or at a line break. */
const BOUNDARY = /[.!?。！？]["')\]]?\s|\n/;

/**
 * Devanagari has no sentence-final full stop of its own in modern usage — it
 * uses the danda (।) and the double danda (॥), neither of which is matched by
 * the Latin set above. Without these a Hindi reply is one unbroken sentence,
 * which is exactly the "speaks only after the whole answer is written" failure
 * this class exists to prevent.
 */
const DANDA = /[।॥]\s?/;

/** Below this many characters a fragment is held back rather than spoken alone. */
const MIN_SPEAKABLE = 3;

/**
 * A sentence still going past this length is spoken up to its last clause
 * break rather than held for its full stop: a long sentence otherwise reaches
 * the voice only when it ends, and she falls silent behind her own text.
 */
const LONG_CLAUSE = 90;
/** A clause break — comma, semicolon, colon or dash — followed by a space. */
const CLAUSE = /[,;:—]\s/g;

/**
 * A buffer that already ends like a sentence — terminal punctuation, maybe a
 * closing quote — with nothing after it yet. The model's last sentence always
 * looks like this, because nothing follows it to supply the space.
 */
const SETTLED = /[.!?。！？।॥]["')\]]?\s*$/;

/** In opening mode, the first clause break at or after this many characters is spoken on its own. */
const OPENING_MIN = 25;

/** How long a caller lets the stream stay quiet before calling `settle`. */
export const SETTLE_AFTER_MS = 250;

export class SentenceStream {
  private buffer = '';
  /** Whether nothing has been released yet, for opening mode. */
  private first = true;

  /**
   * `opening`: speak the first sentence's opening clause as soon as its comma
   * streams in. The first words are the whole latency budget, and a long
   * first sentence otherwise holds all of them until its full stop.
   */
  constructor(private readonly options: { opening?: boolean } = {}) {}

  /**
   * Feed a delta; get back whatever complete sentences it finished.
   *
   * Returns an array rather than invoking a callback so the caller decides what
   * a sentence costs — in the voice socket, each one is a separate request to
   * the TTS server and the first one is the whole latency budget.
   */
  push(delta: string): string[] {
    this.buffer += delta;
    const ready: string[] = [];

    if (this.options.opening && this.first) {
      const opening = openingClause(this.buffer);
      if (opening !== null) {
        ready.push(this.buffer.slice(0, opening).trim());
        this.buffer = this.buffer.slice(opening);
      }
    }

    for (;;) {
      const match = nextBoundary(this.buffer);
      if (!match) break;
      const end = match.index + match[0].length;
      const sentence = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end);
      if (sentence.length >= MIN_SPEAKABLE) ready.push(sentence);
    }

    if (this.buffer.length > LONG_CLAUSE) {
      let cut = -1;
      for (const match of this.buffer.matchAll(CLAUSE)) if (match.index >= 30) cut = match.index + 1;
      if (cut > 0) {
        ready.push(this.buffer.slice(0, cut).trim());
        this.buffer = this.buffer.slice(cut);
      }
    }

    if (ready.length) this.first = false;
    return ready;
  }

  /**
   * What is held back, if it already ends like a sentence — for a caller whose
   * stream has gone quiet for `SETTLE_AFTER_MS`. The model's last sentence has
   * nothing after it to supply the space `BOUNDARY` waits for, so without this
   * it waited for the whole turn to finish, persistence included. A decimal or
   * an abbreviation mid-reply is never quiet that long: more text follows it
   * within milliseconds of streaming.
   */
  settle(): string[] {
    return SETTLED.test(this.buffer) ? this.flush() : [];
  }

  /** The reply is finished: whatever is left is a sentence whether it ends like one or not. */
  flush(): string[] {
    const tail = this.buffer.trim();
    this.buffer = '';
    if (tail.length < MIN_SPEAKABLE) return [];
    this.first = false;
    return [tail];
  }

  /** Abandon the reply — barge-in, or a stopped turn. Nothing buffered is ever spoken. */
  reset(): void {
    this.buffer = '';
    this.first = true;
  }

  /** Whether anything is held back, for a caller deciding if a flush is worth it. */
  get pending(): string {
    return this.buffer;
  }
}

/**
 * Where the opening clause ends, or null: the first clause break at or after
 * `OPENING_MIN`, provided no sentence boundary comes before it (that sentence
 * is short enough to go whole).
 */
function openingClause(text: string): number | null {
  const boundary = nextBoundary(text);
  for (const match of text.matchAll(CLAUSE)) {
    if (boundary && match.index >= boundary.index) return null;
    if (match.index >= OPENING_MIN) return match.index + 1;
  }
  return null;
}

/** The earlier of a Latin boundary and a danda, so both scripts split in one pass. */
function nextBoundary(text: string): RegExpExecArray | null {
  const latin = BOUNDARY.exec(text);
  const danda = DANDA.exec(text);
  if (!latin) return danda;
  if (!danda) return latin;
  return danda.index < latin.index ? danda : latin;
}

/**
 * Text as it should be heard.
 *
 * Markdown read aloud is noise: asterisks become "asterisk" in some voices and
 * silence in others, and a backtick-quoted id is unpronounceable either way.
 * The screen still shows the original — this is only what reaches the server.
 *
 * Moved here from the browser, because the stripping now has to happen before
 * the text leaves the lab rather than before it reaches `speechSynthesis`.
 */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
