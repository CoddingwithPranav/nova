/**
 * How `find_tools` orders what it finds.
 *
 * It used to keep any tool matching *any* word of the query, in alphabetical
 * order, and cut at thirty. A model asks in sentences — "make a picture",
 * "speech to text" — and "a" and "to" match every tool, so the thirty kept
 * were the thirty whose names sort first, and the tools added last
 * (`stt.local`, `tts.piper`, `image.remove-background`) were never shown.
 * Now filler words are dropped and each tool is scored by where the words
 * land; the cut takes the weakest matches, whatever their names.
 */

export interface SearchableTool {
  id: string;
  name: string;
  description: string;
  category: string;
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'any', 'as', 'at', 'be', 'by', 'can', 'do', 'for', 'from', 'get', 'give', 'i', 'in', 'into',
  'is', 'it', 'make', 'me', 'my', 'of', 'on', 'or', 'please', 'some', 'something', 'that', 'the', 'this', 'to',
  'tool', 'tools', 'use', 'want', 'with', 'you',
]);

/** Everyday words for what the manifests call something else. */
const SYNONYMS: Record<string, string[]> = {
  picture: ['image'],
  photo: ['image'],
  pic: ['image'],
  drawing: ['image'],
  clip: ['video'],
  film: ['video'],
  song: ['music'],
  track: ['music'],
  voice: ['speech'],
  say: ['speech'],
  speak: ['speech'],
  transcribe: ['transcribe', 'speech to text'],
  news: ['search', 'feed'],
  mail: ['email'],
};

/** Words that carry the request, each with the spellings a manifest may use for it. */
export function queryTerms(query: string): string[][] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}.-]+/u)
    .filter((word) => word && !STOP_WORDS.has(word))
    .map((word) => [word, ...(SYNONYMS[word] ?? [])]);
}

/**
 * Tools that match the query, best first. A word in the id or name outweighs
 * one in the category, which outweighs one in the description, and a tool
 * matching every word ranks above one matching some. An empty query (or one
 * of filler words alone) lists everything, by name.
 */
export function rankTools<T extends SearchableTool>(tools: readonly T[], query: string): T[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [...tools];

  const scored: { tool: T; score: number }[] = [];
  for (const tool of tools) {
    const id = tool.id.toLowerCase();
    const name = tool.name.toLowerCase();
    const category = tool.category.toLowerCase();
    const description = tool.description.toLowerCase();
    let score = 0;
    let matched = 0;
    for (const spellings of terms) {
      let best = 0;
      for (const word of spellings) {
        if (id.includes(word) || name.includes(word)) best = Math.max(best, 5);
        else if (category.includes(word)) best = Math.max(best, 2);
        else if (description.includes(word)) best = Math.max(best, 1);
      }
      if (best > 0) matched += 1;
      score += best;
    }
    if (matched === 0) continue;
    if (matched === terms.length) score += 3 * terms.length;
    scored.push({ tool, score });
  }
  return scored.sort((a, b) => b.score - a.score).map((entry) => entry.tool);
}
