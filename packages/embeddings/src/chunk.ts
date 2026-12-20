/**
 * Splitting a document into retrievable pieces.
 *
 * Pure, and tested on its own, because the chunker decides what retrieval can
 * ever find: a passage split down the middle is a passage neither half
 * answers for.
 *
 * It splits on structure before it splits on length — a Markdown heading, then
 * a paragraph, then a sentence — so a chunk is usually a thing someone wrote
 * rather than a window that happened to land there.
 */

export interface ChunkOptions {
  /**
   * Roughly how long a chunk may be, in characters.
   *
   * Characters rather than tokens deliberately: a real tokeniser here would
   * mean loading the model to split a file, and the embedder truncates
   * anything over its own limit regardless. ~1200 characters is comfortably
   * inside bge-small's 512 tokens for English prose.
   */
  maxChars?: number;
  /** How much of the previous chunk to repeat, so a split sentence survives. */
  overlapChars?: number;
}

export interface Chunk {
  text: string;
  /** Position in the source, for a stable `source` id. */
  index: number;
}

const DEFAULTS = { maxChars: 1200, overlapChars: 150 } as const;

export function chunk(text: string, options: ChunkOptions = {}): Chunk[] {
  const maxChars = options.maxChars ?? DEFAULTS.maxChars;
  const overlapChars = options.overlapChars ?? DEFAULTS.overlapChars;

  const normalised = text.replace(/\r\n/g, '\n').trim();
  if (!normalised) return [];

  const pieces = splitByHeading(normalised).flatMap((section) =>
    section.length <= maxChars ? [section] : splitLong(section, maxChars, overlapChars),
  );

  return pieces
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0)
    .map((text, index) => ({ text, index }));
}

/**
 * Markdown sections, heading included.
 *
 * The heading stays with its body because it is often the only place the
 * subject is named — a section that says "it is refused outright" retrieves
 * for nothing once "Credentials" has been cut off the top of it.
 */
function splitByHeading(text: string): string[] {
  const lines = text.split('\n');
  const sections: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (/^#{1,6}\s/.test(line) && current.length > 0) {
      sections.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) sections.push(current.join('\n'));

  return sections.filter((section) => section.trim().length > 0);
}

/** A long section, split on paragraphs and then sentences, with overlap. */
function splitLong(text: string, maxChars: number, overlapChars: number): string[] {
  const units = text.split(/\n{2,}/).flatMap((paragraph) =>
    paragraph.length <= maxChars ? [paragraph] : splitSentences(paragraph, maxChars),
  );

  const chunks: string[] = [];
  let current = '';

  for (const unit of units) {
    if (current && current.length + unit.length + 2 > maxChars) {
      chunks.push(current);
      current = overlapChars > 0 ? tail(current, overlapChars) : '';
    }
    current = current ? `${current}\n\n${unit}` : unit;
  }
  if (current.trim()) chunks.push(current);

  return chunks;
}

function splitSentences(text: string, maxChars: number): string[] {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const out: string[] = [];
  let current = '';

  for (const sentence of sentences) {
    // A single sentence longer than the limit is cut hard. Nothing better is
    // available, and refusing to split it would drop the passage entirely.
    if (sentence.length > maxChars) {
      if (current) {
        out.push(current);
        current = '';
      }
      for (let i = 0; i < sentence.length; i += maxChars) {
        out.push(sentence.slice(i, i + maxChars));
      }
      continue;
    }

    if (current && current.length + sentence.length + 1 > maxChars) {
      out.push(current);
      current = '';
    }
    current = current ? `${current} ${sentence}` : sentence;
  }
  if (current) out.push(current);

  return out;
}

/** The last whole sentence or so of a chunk, to open the next one with. */
function tail(text: string, chars: number): string {
  const slice = text.slice(-chars);
  const boundary = slice.search(/[.!?]\s/);
  return boundary === -1 ? slice.trim() : slice.slice(boundary + 2).trim();
}
