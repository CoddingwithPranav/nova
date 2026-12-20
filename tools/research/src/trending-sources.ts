import { XMLParser } from 'fast-xml-parser';

/**
 * Reading what is trending — pure parsers over the responses, so each source
 * is tested from a fixture and the node's own tests need no network.
 *
 * Three signals, none of which needs a key:
 * - **YouTube's most-popular chart** (`videos.list chart=mostPopular`) — one
 *   quota unit, from the general pool, not the scarce `search.list` bucket.
 * - **Google Trends' daily RSS** for a region.
 * - **Apple Music's most-played chart** for a storefront, with each track's
 *   30-second preview looked up on iTunes (or Deezer as a fallback) so the
 *   song can be *heard* on the Overview page, not just named.
 */

export interface TrendingVideo {
  videoId: string;
  title: string;
  channel: string;
  views: number | null;
  likes: number | null;
  durationSeconds: number | null;
  publishedAt: string | null;
  tags: string[];
  url: string;
}

/** `videos.list` with `part=snippet,statistics,contentDetails`. */
export function parseMostPopular(payload: unknown, options: { maxSeconds?: number } = {}): TrendingVideo[] {
  const items = ((payload as { items?: unknown[] } | null)?.items ?? []) as Array<Record<string, unknown>>;
  const out: TrendingVideo[] = [];
  for (const item of items) {
    const snippet = (item['snippet'] ?? {}) as Record<string, unknown>;
    const stats = (item['statistics'] ?? {}) as Record<string, unknown>;
    const details = (item['contentDetails'] ?? {}) as Record<string, unknown>;
    const videoId = typeof item['id'] === 'string' ? item['id'] : '';
    if (!videoId) continue;
    const durationSeconds = isoDurationSeconds(typeof details['duration'] === 'string' ? details['duration'] : '');
    if (options.maxSeconds && durationSeconds !== null && durationSeconds > options.maxSeconds) continue;
    out.push({
      videoId,
      title: String(snippet['title'] ?? ''),
      channel: String(snippet['channelTitle'] ?? ''),
      views: count(stats['viewCount']),
      likes: count(stats['likeCount']),
      durationSeconds,
      publishedAt: typeof snippet['publishedAt'] === 'string' ? snippet['publishedAt'] : null,
      tags: Array.isArray(snippet['tags']) ? (snippet['tags'] as unknown[]).filter((tag): tag is string => typeof tag === 'string').slice(0, 10) : [],
      url: `https://www.youtube.com/watch?v=${videoId}`,
    });
  }
  return out;
}

export interface TrendingSearch {
  query: string;
  /** Google's "200+"-style approximation. */
  traffic: string | null;
  publishedAt: string | null;
  /** Headlines Google attached, when any. */
  news: string[];
}

/** `https://trends.google.com/trending/rss?geo=IN`. */
export function parseTrendsRss(xml: string): TrendingSearch[] {
  const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: false, isArray: (name) => name === 'item' || name === 'ht:news_item' });
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(xml) as Record<string, unknown>;
  } catch {
    return [];
  }
  const rss = doc['rss'] as Record<string, unknown> | undefined;
  const channel = rss?.['channel'] as Record<string, unknown> | undefined;
  const items = (channel?.['item'] ?? []) as Array<Record<string, unknown>>;
  return items
    .map((item) => {
      const news = ((item['ht:news_item'] ?? []) as Array<Record<string, unknown>>)
        .map((entry) => textOf(entry['ht:news_item_title']))
        .filter((title) => title.length > 0)
        .slice(0, 3);
      return {
        query: textOf(item['title']),
        traffic: textOf(item['ht:approx_traffic']) || null,
        publishedAt: textOf(item['pubDate']) || null,
        news,
      };
    })
    .filter((entry) => entry.query.length > 0);
}

export interface ChartTrack {
  rank: number;
  title: string;
  artist: string;
  /** Apple's own track id, for the iTunes lookup. */
  appleId: string | null;
  link: string | null;
  artworkUrl: string | null;
  genre: string | null;
}

/** `rss.marketingtools.apple.com/api/v2/<storefront>/music/most-played/<n>/songs.json`. */
export function parseAppleChart(payload: unknown): ChartTrack[] {
  const feed = (payload as { feed?: { results?: unknown[] } } | null)?.feed;
  const results = (feed?.results ?? []) as Array<Record<string, unknown>>;
  return results.map((entry, index) => ({
    rank: index + 1,
    title: String(entry['name'] ?? ''),
    artist: String(entry['artistName'] ?? ''),
    appleId: typeof entry['id'] === 'string' ? entry['id'] : null,
    link: typeof entry['url'] === 'string' ? entry['url'] : null,
    artworkUrl: typeof entry['artworkUrl100'] === 'string' ? entry['artworkUrl100'] : null,
    genre: Array.isArray(entry['genres']) ? (String(((entry['genres'] as Array<Record<string, unknown>>)[0] ?? {})['name'] ?? '') || null) : null,
  }));
}

export interface Preview {
  url: string;
  source: 'itunes' | 'deezer';
  /** The container the preview URL serves — m4a from Apple, mp3 from Deezer. */
  extension: 'm4a' | 'mp3';
  mimeType: string;
  durationSeconds: number;
}

/** `itunes.apple.com/lookup?id=…` or `/search?term=…&entity=song`. */
export function parseItunesPreview(payload: unknown): Preview | null {
  const results = ((payload as { results?: unknown[] } | null)?.results ?? []) as Array<Record<string, unknown>>;
  const hit = results.find((entry) => typeof entry['previewUrl'] === 'string');
  if (!hit) return null;
  return { url: hit['previewUrl'] as string, source: 'itunes', extension: 'm4a', mimeType: 'audio/mp4', durationSeconds: 30 };
}

/** `api.deezer.com/search?q=…`. */
export function parseDeezerPreview(payload: unknown): Preview | null {
  const data = ((payload as { data?: unknown[] } | null)?.data ?? []) as Array<Record<string, unknown>>;
  const hit = data.find((entry) => typeof entry['preview'] === 'string' && (entry['preview'] as string).length > 0);
  if (!hit) return null;
  return { url: hit['preview'] as string, source: 'deezer', extension: 'mp3', mimeType: 'audio/mpeg', durationSeconds: 30 };
}

/** `PT1M3S` → 63. Null for anything that is not an ISO 8601 duration. */
export function isoDurationSeconds(value: string): number | null {
  const match = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value);
  if (!match) return null;
  const [, d, h, m, s] = match;
  return Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
}

function count(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (value && typeof value === 'object' && '#text' in (value as Record<string, unknown>)) return textOf((value as Record<string, unknown>)['#text']);
  return '';
}

