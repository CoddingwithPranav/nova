/**
 * Turning whatever an upstream node produced into text a model can read.
 *
 * A prompt field is declared `z.unknown()` on purpose: a binding may deliver a
 * string, but it may just as easily deliver the search results array or the
 * metadata object of the node before it, and refusing those would make the
 * commonest chain in the repo — fetch something, then ask a model about it —
 * need a formatting node in the middle.
 *
 * It lives in the SDK rather than in one tool package because several tool
 * packages need it and a tool may never depend on another tool.
 */
export function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
