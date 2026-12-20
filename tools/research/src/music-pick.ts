import { z } from 'zod';
import { defineTool, type MemoryEntry } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';

/**
 * Today's chart song for the daily song (docs/remake-mix.md, A song a day).
 *
 * The operator's call (2026-10-04): one remade song a day instead of a forty-
 * minute mix a week, the songs joined once they reach forty-five minutes. A
 * chart moves slowly, so a day's pick is the highest song not picked in the
 * last `avoidDays` — remembered through `ctx.memory` (ADR 0029), the one way a
 * tool knows what earlier runs did. Only the title and artist are kept: the
 * song itself is never fetched, and `music.inspire` strips both names from
 * what it writes.
 */

const SCOPE = 'songs:picked';

const inputSchema = z.object({
  tracks: z
    .array(z.object({ title: z.string(), artist: z.string() }).passthrough())
    .min(1)
    .describe("The chart — bind `music.trending`'s `tracks`."),
  avoidDays: z.number().int().min(1).max(365).default(60).describe('A song picked within this many days is skipped.'),
});

const outputSchema = z.object({
  title: z.string(),
  artist: z.string(),
  /** Where it sits on today's chart, 1-based. */
  rank: z.number(),
  /** True when every song on the chart was picked recently and the oldest pick came round again. */
  repeated: z.boolean(),
});

/** A song's identity across charts — case and punctuation do not make it a new song. */
export function songKey(title: string, artist: string): string {
  const clean = (text: string) => text.toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return `${clean(title)}|${clean(artist)}`;
}

/**
 * The first chart song not picked since `since`, or — when the whole chart
 * was — the one picked longest ago, so a quiet chart still makes a song.
 */
export function pickSong(
  tracks: ReadonlyArray<{ title: string; artist: string }>,
  history: readonly MemoryEntry[],
  since: Date,
): { index: number; repeated: boolean } {
  const lastPicked = new Map<string, number>();
  for (const entry of history) {
    const key = typeof entry.value['key'] === 'string' ? entry.value['key'] : null;
    const at = Date.parse(entry.createdAt);
    if (key && Number.isFinite(at) && at > (lastPicked.get(key) ?? -Infinity)) lastPicked.set(key, at);
  }
  const keys = tracks.map((track) => songKey(track.title, track.artist));
  const fresh = keys.findIndex((key) => (lastPicked.get(key) ?? -Infinity) < since.getTime());
  if (fresh >= 0) return { index: fresh, repeated: false };
  let oldest = 0;
  keys.forEach((key, index) => {
    if ((lastPicked.get(key) ?? 0) < (lastPicked.get(keys[oldest]!) ?? 0)) oldest = index;
  });
  return { index: oldest, repeated: true };
}

export const musicPickTool = defineTool({
  id: 'music.pick',
  name: "Pick today's chart song",
  version: '1.0.0',
  description: 'The highest chart song not picked in the last 60 days — one a day for the daily song. Remembers its picks; never fetches the song.',
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 30_000,
  retry: { attempts: 2, backoffMs: 5_000 },
  idempotent: true,
  node: { icon: 'ListMusic' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    const history = await ctx.memory.recent(SCOPE, 400);
    const since = new Date(Date.now() - input.avoidDays * 86_400_000);
    const { index, repeated } = pickSong(input.tracks, history, since);
    const track = input.tracks[index]!;
    await ctx.memory.append(SCOPE, { key: songKey(track.title, track.artist), title: track.title, artist: track.artist });
    await ctx.reportProgress(100, `${index + 1}. ${track.title}`);
    return toolResult({ title: track.title, artist: track.artist, rank: index + 1, repeated }, { metadata: { repeated } });
  },
});
