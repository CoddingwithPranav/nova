import { z } from 'zod';
import { defineTool, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { parseAppleChart, parseDeezerPreview, parseItunesPreview, type ChartTrack, type Preview } from './trending-sources.js';

/**
 * The songs trending right now, as playable files (docs/growth-loop.md).
 *
 * Apple's most-played chart for a storefront is the ranked list. Google AI
 * Mode — asked which songs Reels and Shorts are actually using this week —
 * can add the ones the platforms are riding, which a sales chart lags; it
 * is off by default while the gateway's extension flaps (2026-09-15). iTunes'
 * lookup gives each a 30-second preview, with Deezer's search as the
 * fallback when Apple has none. Each preview is fetched through `ctx.http` and stored as an
 * audio artifact, so the Overview page can play it.
 *
 * **These previews are copyrighted and are for listening only.** Nothing in
 * this lab mixes one into a video: a published clip carrying one would be
 * muted or claimed by Content ID. The point is to hear what the platform's
 * viewers are hearing and, if a song fits, add it in-app where the platform
 * licenses it. The node says so on every track.
 */

const APPLE_CHART = 'https://rss.marketingtools.apple.com/api/v2';
const ITUNES = 'https://itunes.apple.com';
const DEEZER = 'https://api.deezer.com';
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024;

const inputSchema = z.object({
  storefront: z.string().length(2).default('in').describe('Apple Music storefront — "in" for India, "us".'),
  limit: z.number().int().min(1).max(25).default(10).describe('How many of the top chart songs to fetch.'),
  savePreviews: z.boolean().default(true).describe('Store each 30-second preview as an audio file, for listening on the Overview page.'),
});

const trackSchema = z.object({
  rank: z.number(),
  title: z.string(),
  artist: z.string(),
  genre: z.string().nullable(),
  link: z.string().nullable(),
  artworkUrl: z.string().nullable(),
  /** Where the song was named: Apple's chart, or Google AI Mode's answer on what Reels and Shorts use. */
  namedBy: z.literal('apple-chart'),
  /** Where the preview came from, or null when none was found. */
  previewSource: z.enum(['itunes', 'deezer']).nullable(),
  /** The stored 30-second preview — for listening only, never for a published video. */
  preview: z
    .object({
      type: z.literal('file'),
      artifactId: z.string(),
      filename: z.string(),
      mimeType: z.string(),
      size: z.number(),
      previewable: z.boolean(),
    })
    .nullable(),
});

const outputSchema = z.object({
  tracks: z.array(trackSchema),
  /** One line per track, for a caption or a brief. */
  summary: z.string(),
  /** Stated on every result, because it is the one thing that must not be forgotten. */
  licence: z.string(),
  storefront: z.string(),
  readAt: z.string(),
  /** Which sources answered, and which did not and why. */
  sourcesRead: z.array(z.string()),
  sourcesSkipped: z.array(z.object({ source: z.string(), reason: z.string() })),
});

export const LICENCE_NOTE =
  'Previews are copyrighted recordings for listening and choosing only. Do not mix one into a published video — add the song in the platform\'s own app, where it is licensed.';

/** How long one JSON read may take, and how many times it is tried. A CDN that stalls for a minute is a stall, not an outage. */
const JSON_TIMEOUT_MS = 45_000;
const JSON_ATTEMPTS = 2;
const JSON_RETRY_AFTER_MS = 5_000;

async function fetchJson(ctx: ToolContext, url: string, what: string): Promise<unknown> {
  let last: unknown;
  for (let attempt = 1; attempt <= JSON_ATTEMPTS; attempt += 1) {
    try {
      const response = await ctx.http.request(url, { signal: ctx.signal, timeoutMs: JSON_TIMEOUT_MS, maxResponseBytes: 2 * 1024 * 1024, headers: { accept: 'application/json' } });
      if (response.status !== 200) throw new Error(`${what} answered ${response.status}`);
      return JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8')) as unknown;
    } catch (cause) {
      last = cause;
      if (ctx.signal?.aborted || attempt === JSON_ATTEMPTS) break;
      ctx.logger.warn(`${what} did not answer (${(cause as Error).message}); trying once more in ${JSON_RETRY_AFTER_MS / 1000}s`);
      await new Promise((resolve) => setTimeout(resolve, JSON_RETRY_AFTER_MS));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function findPreview(ctx: ContextLike, track: ChartTrack, storefront: string): Promise<Preview | null> {
  if (track.appleId) {
    try {
      const preview = parseItunesPreview(await fetchJson(ctx, `${ITUNES}/lookup?id=${encodeURIComponent(track.appleId)}&country=${storefront}`, 'iTunes'));
      if (preview) return preview;
    } catch (cause) {
      ctx.logger.warn(`iTunes lookup failed for "${track.title}": ${(cause as Error).message}`);
    }
  }
  try {
    const term = `${track.title} ${track.artist}`;
    const preview = parseItunesPreview(await fetchJson(ctx, `${ITUNES}/search?term=${encodeURIComponent(term)}&entity=song&country=${storefront}&limit=1`, 'iTunes'));
    if (preview) return preview;
  } catch (cause) {
    ctx.logger.warn(`iTunes search failed for "${track.title}": ${(cause as Error).message}`);
  }
  try {
    return parseDeezerPreview(await fetchJson(ctx, `${DEEZER}/search?q=${encodeURIComponent(`${track.title} ${track.artist}`)}&limit=1`, 'Deezer'));
  } catch (cause) {
    ctx.logger.warn(`Deezer search failed for "${track.title}": ${(cause as Error).message}`);
    return null;
  }
}

type ContextLike = ToolContext;

async function trending(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const storefront = input.storefront.toLowerCase();
  const sourcesRead: string[] = [];
  const sourcesSkipped: Array<{ source: string; reason: string }> = [];

  await ctx.reportProgress(5, 'Reading the chart');
  const chart: Array<ChartTrack & { namedBy: 'apple-chart' }> = parseAppleChart(
    await fetchJson(ctx, `${APPLE_CHART}/${storefront}/music/most-played/${input.limit}/songs.json`, "Apple's chart"),
  )
    .slice(0, input.limit)
    .map((track) => ({ ...track, namedBy: 'apple-chart' as const }));
  if (chart.length === 0) ctx.logger.warn('The chart came back empty');
  else sourcesRead.push('apple-chart');

  const tracks: z.infer<typeof trackSchema>[] = [];
  for (const [index, track] of chart.entries()) {
    await ctx.reportProgress(10 + Math.round((index / Math.max(1, chart.length)) * 85), `${track.rank}. ${track.title} — ${track.artist}`);
    let preview: z.infer<typeof trackSchema>['preview'] = null;
    let previewSource: Preview['source'] | null = null;
    if (input.savePreviews) {
      const found = await findPreview(ctx, track, storefront);
      if (found) {
        try {
          const response = await ctx.http.request(found.url, { signal: ctx.signal, timeoutMs: 60_000, maxResponseBytes: MAX_PREVIEW_BYTES, stream: true });
          if (response.status !== 200 || !response.stream) throw new Error(`the preview answered ${response.status}`);
          const stored = await ctx.saveArtifact(response.stream, {
            filename: `${String(track.rank).padStart(2, '0')}-${slug(track.title)}-${slug(track.artist)}.${found.extension}`,
            kind: 'AUDIO',
            mimeType: found.mimeType,
            metadata: {
              title: track.title,
              artist: track.artist,
              rank: track.rank,
              chart: `apple-most-played-${storefront}`,
              previewSource: found.source,
              sourceUrl: found.url,
              licence: LICENCE_NOTE,
              // A preview is the Overview card's whole content, not a step on
              // the way to a video. Run inside a workflow it is neither the
              // run's final nor a publisher's input, so retention (ADR 0027)
              // read it as an intermediate and deleted every one ten minutes
              // after the run — on 2026-09-15 the card kept pointing at ten
              // ids that 404'd, and every player showed "Format error". Kept
              // is the one thing retention never touches, and is what a
              // preview is: kept until the next chart read replaces it.
              kept: true,
            },
            maxBytes: MAX_PREVIEW_BYTES,
          });
          preview = { type: 'file', artifactId: stored.id, filename: stored.filename, mimeType: stored.mimeType, size: stored.bytes, previewable: true };
          previewSource = found.source;
        } catch (cause) {
          ctx.logger.warn(`Could not store the preview for "${track.title}": ${(cause as Error).message}`);
        }
      }
    }
    tracks.push({ rank: track.rank, title: track.title, artist: track.artist, genre: track.genre, link: track.link, artworkUrl: track.artworkUrl, namedBy: track.namedBy, previewSource, preview });
  }

  await ctx.reportProgress(100, 'Ready');
  return toolResult(
    {
      tracks,
      summary: tracks.map((track) => `${track.rank}. ${track.title} — ${track.artist}${track.genre ? ` (${track.genre})` : ''}`).join('\n'),
      licence: LICENCE_NOTE,
      storefront,
      readAt: new Date().toISOString(),
      sourcesRead,
      sourcesSkipped,
    },
    {
      metadata: { chart: `apple-most-played-${storefront}`, licence: LICENCE_NOTE, sourcesRead, sourcesSkipped },
      metrics: { tracks: tracks.length, previews: tracks.filter((track) => track.preview).length },
    },
  );
}


function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'track';
}

export const musicTrendingTool = defineTool({
  id: 'music.trending',
  name: 'Trending Music',
  version: '1.0.0',
  description:
    "The songs at the top of Apple Music's chart for a country, each with a stored 30-second preview to listen to on the Overview page — for choosing a sound to add in-app, never for mixing into a published video.",
  category: 'network',
  inputSchema,
  outputSchema,
  // Up to 20 previews and a chart read that may be retried: a slow evening
  // is minutes, not seconds.
  timeoutMs: 10 * 60_000,
  // A CDN stall is a minute, not thirteen seconds (2026-09-15: Apple's chart
  // did not answer from the server for about that long, twice in a row).
  retry: { attempts: 3, backoffMs: 60_000 },
  idempotent: true,
  // No pool: the chart and the previews are plain HTTP, and nothing here
  // asks a model anything.
  node: { icon: 'Music' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  execute: (input, ctx) => trending(input, ctx),
});
