/**
 * A one-line summary of what a job produced, for the log.
 *
 * The Jobs page shows a stream of events and, until now, the last of them was
 * always the word "Completed". Whether a chat node had returned three
 * paragraphs or an empty string, whether a generation had stored a 40 MB clip
 * or a 12 KB thumbnail, looked identical — you had to open the run view to find
 * out, one job at a time. That is the difference between a log you scan and a
 * log you interrogate.
 *
 * Deliberately lossy and deliberately pure. This is the *log*, not the output:
 * the full value is on the job row, and anything here is a hint that tells you
 * whether opening it is worth doing. Being a pure function of the value is what
 * lets it be tested, which matters because it runs on every completed job and a
 * throw here would fail work that had already succeeded.
 */

/** How much of a preview reaches the log. Long enough to recognise, short
 * enough that a hundred of them still scan. */
const MAX_PREVIEW = 180;

/**
 * Fields worth showing, most informative first.
 *
 * Ordered by what a reader actually wants to see: the content a node produced
 * beats an id of it. Checked against the real tools rather than guessed — the
 * first pass omitted `message` and `data`, so echo and logger both fell through
 * to naming their keys while the value they had produced sat one field away.
 *
 * The container names (`video`, `image`, `audio`, `file`) are here because a
 * generation node's useful detail is one level down: `video.filename` is worth
 * far more on a log line than the artifact id beside it.
 */
const NOTABLE = [
  'text',
  'message',
  'answer',
  'report',
  'data',
  'title',
  'video',
  'image',
  'audio',
  'file',
  'filename',
  'url',
  'summary',
  'artifactId',
  'videoId',
];

export function outputPreview(value: unknown): string | null {
  const preview = describe(value, 0);
  if (preview === null) return null;
  const trimmed = preview.trim();
  return trimmed === '' ? null : truncate(trimmed);
}

function describe(value: unknown, depth: number): string | null {
  if (value === null || value === undefined) return null;

  if (typeof value === 'string') return oneLine(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);

  if (Array.isArray(value)) {
    if (value.length === 0) return 'empty';
    // A count, not the contents. An array of ten search results rendered inline
    // is a wall of text that says less than "10 items" does.
    return `${value.length} ${value.length === 1 ? 'item' : 'items'}`;
  }

  if (typeof value !== 'object') return null;
  // One level. A file reference nested inside a result object is worth
  // reaching; the whole tree is the output view's job, not the log's.
  if (depth > 1) return null;

  const record = value as Record<string, unknown>;

  // A nested object contributes a bare value, never `key: value`. Labelling it
  // again inside a label reads as `video: filename: clip.mp4`, which is worse
  // than either half alone.
  if (depth > 0) {
    for (const key of NOTABLE) {
      const described = key in record ? describe(record[key], depth + 1) : null;
      if (described !== null && described !== '') return described;
    }
    return null;
  }

  const parts: string[] = [];
  const seen = new Set<string>();

  for (const key of NOTABLE) {
    if (!(key in record)) continue;
    const described = describe(record[key], depth + 1);
    if (described === null || described === '') continue;
    // A generation node reports its artifact id twice — once inside the file
    // reference and once beside it — and saying so twice is noise.
    if (seen.has(described)) continue;
    seen.add(described);
    parts.push(`${key}: ${described}`);
    if (parts.length >= 2) break;
  }

  if (parts.length > 0) return parts.join(' · ');

  // Nothing recognised. Naming the keys still beats "Completed" — it says what
  // shape came back, which is what a binding is about to be written against.
  const keys = Object.keys(record);
  if (keys.length === 0) return null;
  return keys.slice(0, 6).join(', ') + (keys.length > 6 ? ', …' : '');
}

/** Newlines would break one event into several visual lines in the log. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncate(text: string): string {
  return text.length <= MAX_PREVIEW ? text : `${text.slice(0, MAX_PREVIEW - 1)}…`;
}
