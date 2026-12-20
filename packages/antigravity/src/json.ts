/**
 * Reading JSON out of a model's reply.
 *
 * A reply is typed text, not an encoder's output: it comes fenced, after prose,
 * with a literal line break inside a string, with a `"` that is a quotation
 * mark in the prose, and — seen live — with a second complete reply pasted
 * into the middle of the first. These helpers are the one place those repairs
 * live. They started in the idea node (`tools/idea`), and moved here so every
 * tool that asks for JSON reads it the same way without depending on another
 * tool.
 */

/**
 * The balanced object starting at `reply[start]`, repaired and parsed.
 *
 * Repairs two things while scanning:
 *
 * - An unescaped control character inside a string — a long field reliably
 *   comes back with a literal line break instead of `\n`.
 * - A literal `"` inside a string that is punctuation, not the end of the
 *   value — `the "eyes" glow`. Whether a `"` closes the string is decided by
 *   what follows it: real JSON only ever has `,`, `}`, `]` or `:` directly
 *   after a closing quote, once whitespace is skipped.
 */
export function extractJsonFrom(reply: string, start: number): Record<string, unknown> | null {
  return scanObject(reply, start)?.value ?? null;
}

/** The object at `start` and the index just past its closing brace. */
function scanObject(reply: string, start: number): { value: Record<string, unknown> | null; end: number } | null {
  if (start < 0 || reply[start] !== '{') return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let repaired = '';

  for (let at = start; at < reply.length; at += 1) {
    const character = reply[at]!;

    if (inString) {
      if (escaped) {
        escaped = false;
        repaired += character;
        continue;
      }
      if (character === '\\') {
        escaped = true;
        repaired += character;
        continue;
      }
      if (character === '"') {
        if (closesString(reply, at + 1)) {
          inString = false;
          repaired += character;
        } else {
          repaired += '\\"';
        }
        continue;
      }
      repaired += JSON_STRING_ESCAPES[character] ?? character;
      continue;
    }

    repaired += character;
    if (character === '"') inString = true;
    else if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return { value: parseObject(repaired), end: at + 1 };
    }
  }

  return null;
}

/** Every place an object could start: `{` followed by a key. */
export function objectStarts(reply: string): number[] {
  const starts: number[] = [];
  for (const match of reply.matchAll(/\{\s*"/g)) starts.push(match.index);
  if (starts.length === 0 && reply.includes('{')) starts.push(reply.indexOf('{'));
  return starts;
}

/**
 * The object in a reply with the most of `fields` filled, ties to the earliest.
 *
 * Every object start is a candidate, not only the first brace: a reply whose
 * first object never closed still holds a complete one further on. Pass the
 * fields that make the answer *the* answer — `["title", "sections"]` for an
 * outline — so a nested object that happens to parse cannot win.
 */
export function extractJsonBy(reply: string, fields: readonly string[], maxCandidates = 12): Record<string, unknown> | null {
  let best: Record<string, unknown> | null = null;
  let bestScore = -1;
  for (const start of objectStarts(reply).slice(0, maxCandidates)) {
    const candidate = extractJsonFrom(reply, start);
    if (!candidate) continue;
    const score = fields.filter((field) => filled(candidate[field])).length;
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
    if (score === fields.length) break;
  }
  return bestScore > 0 || fields.length === 0 ? best : null;
}

/**
 * Every object in a reply that has all of `required` filled, in order —
 * for a reply that is a *list* (problems, issues), where `extractJsonBy`
 * would pick one item and never the list. Objects nested inside a kept one
 * are skipped, so an item's own sub-objects never appear as items.
 */
export function extractJsonObjects(reply: string, required: readonly string[], limit = 64): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  let coveredUntil = -1;
  for (const start of objectStarts(reply).slice(0, limit * 4)) {
    if (start < coveredUntil) continue;
    const scanned = scanObject(reply, start);
    const candidate = scanned?.value;
    if (!scanned || !candidate) continue;
    if (!required.every((field) => filled(candidate[field]))) continue;
    found.push(candidate);
    coveredUntil = scanned.end;
    if (found.length >= limit) break;
  }
  return found;
}

/** A field's text, whatever shape the model chose to put it in. */
export function jsonText(value: unknown, max = 4000): string {
  if (typeof value === 'string') return value.trim().slice(0, max);
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string').join(', ').slice(0, max);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** A list of strings, from an array, or from a string with one item per line. */
export function jsonStrings(value: unknown, maxItems = 20, maxLength = 400): string[] {
  const items = Array.isArray(value)
    ? value.map((entry) => (typeof entry === 'string' ? entry : typeof entry === 'number' ? String(entry) : ''))
    : typeof value === 'string'
      ? value.split(/\n+/)
      : [];
  return items
    .map((entry) => entry.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.slice(0, maxLength))
    .slice(0, maxItems);
}

/** A number in a range, from a number or a numeric string; `fallback` otherwise. */
export function jsonNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number.parseFloat(value.replace(/[^0-9.-]/g, '')) : Number.NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function filled(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  return value !== null && typeof value === 'object';
}

/** The control characters a plain-text reply actually produces inside a string. */
const JSON_STRING_ESCAPES: Record<string, string> = {
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

function closesString(reply: string, at: number): boolean {
  let position = at;
  while (position < reply.length && /\s/.test(reply[position]!)) position += 1;
  if (position >= reply.length) return true;
  return ',}]:'.includes(reply[position]!);
}

function parseObject(candidate: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(candidate);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
