import type { HttpClient } from '@homelab/tool-sdk';
import type { MusicHit } from '@homelab/shared';

/**
 * Song search for the editor's Music tab (docs/editor.md, Music) — pure
 * parsers over each source's captured response, plus thin fetchers that go
 * through the caller's guarded `HttpClient`. None of the three needs a key.
 *
 * - **Openverse** — whole Creative Commons recordings (it indexes Jamendo,
 *   ccMixter, Freesound, Wikimedia), filtered to commercial-use licences.
 * - **Deezer** — any song, and the global chart; 30-second previews whose
 *   URLs are signed and expire, so an import re-reads the track by id.
 * - **iTunes** — the fallback when Deezer has nothing; also 30 s previews.
 *
 * YouTube and Instagram are deliberately absent: neither offers song audio
 * through any API, and taking it from their players breaks their terms.
 */

export const OPENVERSE_URL = process.env['OPENVERSE_URL'] ?? 'https://api.openverse.org/v1';
export const DEEZER_URL = process.env['DEEZER_URL'] ?? 'https://api.deezer.com';
export const ITUNES_URL = process.env['ITUNES_URL'] ?? 'https://itunes.apple.com';
const USER_AGENT = 'home-lab/1.0 (self-hosted video editor)';

export interface Fetcher {
  http: HttpClient;
  signal?: AbortSignal;
}

export class MusicSourceError extends Error {
  constructor(
    readonly source: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'MusicSourceError';
  }
}

// ---------------------------------------------------------------- Openverse

interface OpenverseAudio {
  id?: string;
  title?: string | null;
  url?: string | null;
  creator?: string | null;
  license?: string | null;
  license_version?: string | null;
  attribution?: string | null;
  foreign_landing_url?: string | null;
  thumbnail?: string | null;
  duration?: number | null;
  genres?: string[] | null;
  filetype?: string | null;
}

/** `by-sa` + `3.0` → `CC BY-SA 3.0`; `cc0` → `CC0`; `pdm` → `Public domain`. */
export function licenseLabel(
  license: string | null | undefined,
  version: string | null | undefined,
): string {
  const l = (license ?? '').toLowerCase();
  if (l === 'cc0') return 'CC0';
  if (l === 'pdm') return 'Public domain';
  if (!l) return 'CC';
  return `CC ${l.toUpperCase()}${version ? ` ${version}` : ''}`;
}

export function parseOpenverseAudio(item: OpenverseAudio): MusicHit | null {
  if (!item.id || !item.url) return null;
  const license = licenseLabel(item.license, item.license_version);
  const needsCredit = !['CC0', 'Public domain'].includes(license);
  return {
    source: 'openverse',
    id: item.id,
    title: (item.title ?? '').trim() || 'Untitled',
    artist: (item.creator ?? '').trim() || 'Unknown artist',
    durationSec:
      typeof item.duration === 'number' && item.duration > 0
        ? Math.round(item.duration / 1000)
        : null,
    artworkUrl: item.thumbnail ?? null,
    audioUrl: item.url,
    copyrighted: false,
    isPreview: false,
    license,
    attribution: needsCredit
      ? (item.attribution ??
        `"${item.title ?? 'Untitled'}" by ${item.creator ?? 'unknown'} (${license})`)
      : null,
    link: item.foreign_landing_url ?? null,
    genre: item.genres?.[0] ?? null,
  };
}

export function parseOpenverseSearch(body: { results?: OpenverseAudio[] }): MusicHit[] {
  return (body.results ?? []).map(parseOpenverseAudio).filter((h): h is MusicHit => h !== null);
}

/** Whole, commercially usable CC recordings matching a query. */
export async function searchOpenverse(
  query: string,
  fetcher: Fetcher,
  options: { page?: number; pageSize?: number } = {},
): Promise<MusicHit[]> {
  const params = new URLSearchParams({
    q: query,
    category: 'music',
    // Commercial use and adaptation both: putting a song under a video is an adaptation, so BY-ND is out.
    license_type: 'commercial,modification',
    // Anonymous callers are refused (401) above 20 a page.
    page_size: String(Math.min(20, options.pageSize ?? 20)),
    page: String(options.page ?? 1),
  });
  return parseOpenverseSearch(
    await getJson(`${OPENVERSE_URL}/audio/?${params}`, fetcher, 'Openverse'),
  );
}

export async function openverseTrack(id: string, fetcher: Fetcher): Promise<MusicHit | null> {
  return parseOpenverseAudio(
    await getJson<OpenverseAudio>(
      `${OPENVERSE_URL}/audio/${encodeURIComponent(id)}/`,
      fetcher,
      'Openverse',
    ),
  );
}

// ------------------------------------------------------------------- Deezer

interface DeezerTrack {
  id?: number | string;
  title?: string;
  duration?: number;
  preview?: string;
  link?: string;
  artist?: { name?: string };
  album?: { cover_medium?: string; cover?: string };
  readable?: boolean;
}

export function parseDeezerTrack(track: DeezerTrack): MusicHit | null {
  if (track.id === undefined || !track.preview || track.readable === false) return null;
  return {
    source: 'deezer',
    id: String(track.id),
    title: track.title ?? 'Untitled',
    artist: track.artist?.name ?? 'Unknown artist',
    durationSec: typeof track.duration === 'number' ? track.duration : null,
    artworkUrl: track.album?.cover_medium ?? track.album?.cover ?? null,
    audioUrl: track.preview,
    copyrighted: true,
    isPreview: true,
    license: '©',
    attribution: null,
    link: track.link ?? null,
    genre: null,
  };
}

export function parseDeezerList(body: {
  data?: DeezerTrack[];
  error?: { message?: string };
}): MusicHit[] {
  if (body.error)
    throw new MusicSourceError('Deezer', body.error.message ?? 'Deezer refused the request');
  return (body.data ?? []).map(parseDeezerTrack).filter((h): h is MusicHit => h !== null);
}

export async function searchDeezer(
  query: string,
  fetcher: Fetcher,
  options: { page?: number; limit?: number } = {},
): Promise<MusicHit[]> {
  const limit = options.limit ?? 20;
  const params = new URLSearchParams({
    q: query,
    limit: String(limit),
    index: String(((options.page ?? 1) - 1) * limit),
  });
  return parseDeezerList(await getJson(`${DEEZER_URL}/search?${params}`, fetcher, 'Deezer'));
}

/** Deezer's chart — `0` is worldwide. */
export async function deezerChart(
  fetcher: Fetcher,
  options: { chart?: number; limit?: number } = {},
): Promise<MusicHit[]> {
  return parseDeezerList(
    await getJson(
      `${DEEZER_URL}/chart/${options.chart ?? 0}/tracks?limit=${options.limit ?? 50}`,
      fetcher,
      'Deezer',
    ),
  );
}

export async function deezerTrack(id: string, fetcher: Fetcher): Promise<MusicHit | null> {
  const body = await getJson<DeezerTrack & { error?: { message?: string } }>(
    `${DEEZER_URL}/track/${encodeURIComponent(id)}`,
    fetcher,
    'Deezer',
  );
  if (body.error) return null;
  return parseDeezerTrack(body);
}

// ------------------------------------------------------------------- iTunes

interface ItunesTrack {
  kind?: string;
  trackId?: number;
  trackName?: string;
  artistName?: string;
  previewUrl?: string;
  artworkUrl100?: string;
  trackTimeMillis?: number;
  trackViewUrl?: string;
  primaryGenreName?: string;
}

export function parseItunesTrack(track: ItunesTrack): MusicHit | null {
  if (!track.trackId || !track.previewUrl || (track.kind && track.kind !== 'song')) return null;
  return {
    source: 'itunes',
    id: String(track.trackId),
    title: track.trackName ?? 'Untitled',
    artist: track.artistName ?? 'Unknown artist',
    durationSec:
      typeof track.trackTimeMillis === 'number' ? Math.round(track.trackTimeMillis / 1000) : null,
    // The 100 px thumbnail has a larger sibling at the same path.
    artworkUrl: track.artworkUrl100 ? track.artworkUrl100.replace(/100x100bb/, '300x300bb') : null,
    audioUrl: track.previewUrl,
    copyrighted: true,
    isPreview: true,
    license: '©',
    attribution: null,
    link: track.trackViewUrl ?? null,
    genre: track.primaryGenreName ?? null,
  };
}

export function parseItunesList(body: { results?: ItunesTrack[] }): MusicHit[] {
  return (body.results ?? []).map(parseItunesTrack).filter((h): h is MusicHit => h !== null);
}

export async function searchItunes(
  query: string,
  fetcher: Fetcher,
  options: { limit?: number } = {},
): Promise<MusicHit[]> {
  const params = new URLSearchParams({
    term: query,
    media: 'music',
    entity: 'song',
    limit: String(options.limit ?? 20),
  });
  return parseItunesList(await getJson(`${ITUNES_URL}/search?${params}`, fetcher, 'iTunes'));
}

export async function itunesTrack(id: string, fetcher: Fetcher): Promise<MusicHit | null> {
  return (
    parseItunesList(
      await getJson(`${ITUNES_URL}/lookup?id=${encodeURIComponent(id)}`, fetcher, 'iTunes'),
    )[0] ?? null
  );
}

// -------------------------------------------------------- Apple Music charts

export const APPLE_CHART_URL =
  process.env['APPLE_CHART_URL'] ?? 'https://rss.marketingtools.apple.com/api/v2';

/**
 * The storefronts a "global" chart is read from. Deezer's worldwide chart is
 * the first choice, but Deezer serves nothing to some countries — from nova's
 * Indian address the chart is `{"data":[]}` — so Global falls back to the
 * songs charting across these Apple Music storefronts.
 */
export const GLOBAL_STOREFRONTS = ['us', 'gb', 'in', 'br', 'de', 'mx', 'jp', 'au'] as const;

export interface AppleChartEntry {
  id: string;
  rank: number;
  title: string;
  artist: string;
}

/** `/{storefront}/music/most-played/{n}/songs.json` — the ranked ids, which the iTunes lookup turns into previews. */
export function parseAppleChart(body: {
  feed?: { results?: Array<{ id?: unknown; name?: unknown; artistName?: unknown }> };
}): AppleChartEntry[] {
  return (body.feed?.results ?? []).flatMap((entry, index) =>
    typeof entry.id === 'string'
      ? [
          {
            id: entry.id,
            rank: index + 1,
            title: String(entry.name ?? ''),
            artist: String(entry.artistName ?? ''),
          },
        ]
      : [],
  );
}

export async function appleChart(
  storefront: string,
  fetcher: Fetcher,
  limit = 50,
): Promise<AppleChartEntry[]> {
  return parseAppleChart(
    await getJson(
      `${APPLE_CHART_URL}/${storefront}/music/most-played/${limit}/songs.json`,
      fetcher,
      'Apple Music',
    ),
  );
}

/** Many tracks at once, in the storefront the ids came from — a chart id may not resolve in another. */
export async function itunesLookup(
  ids: string[],
  country: string,
  fetcher: Fetcher,
): Promise<MusicHit[]> {
  if (!ids.length) return [];
  return parseItunesList(
    await getJson(
      `${ITUNES_URL}/lookup?id=${ids.map(encodeURIComponent).join(',')}&country=${country}&entity=song`,
      fetcher,
      'iTunes',
    ),
  );
}

/**
 * Songs ranked by how widely they chart: each storefront's top list scores a
 * song by its place (first scores most), and the scores add up across
 * storefronts. The same song under two ids — one per storefront — counts once,
 * by title and artist. Only songs with a preview are kept.
 */
export function rankAcrossCharts(
  charts: Array<{ entries: AppleChartEntry[]; hits: MusicHit[] }>,
  limit = 50,
): MusicHit[] {
  const norm = (title: string, artist: string) =>
    `${title
      .toLowerCase()
      .replace(/\s*\(.*?\)\s*/g, '')
      .trim()}|${artist.toLowerCase().trim()}`;
  const scored = new Map<string, { hit: MusicHit; score: number }>();
  for (const { entries, hits } of charts) {
    const size = entries.length;
    for (const entry of entries) {
      const hit = hits.find((h) => h.id === entry.id);
      if (!hit) continue;
      const key = norm(hit.title, hit.artist);
      const current = scored.get(key) ?? { hit, score: 0 };
      current.score += size + 1 - entry.rank;
      scored.set(key, current);
    }
  }
  return [...scored.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.hit);
}

/** The global chart from Apple: each storefront's chart and previews, ranked across them. A storefront that fails is skipped. */
export async function appleGlobalChart(
  fetcher: Fetcher,
  storefronts: readonly string[] = GLOBAL_STOREFRONTS,
  limit = 50,
): Promise<MusicHit[]> {
  const charts = await Promise.all(
    storefronts.map(async (storefront) => {
      try {
        const entries = await appleChart(storefront, fetcher, 50);
        return {
          entries,
          hits: await itunesLookup(
            entries.map((e) => e.id),
            storefront,
            fetcher,
          ),
        };
      } catch {
        return { entries: [], hits: [] };
      }
    }),
  );
  if (charts.every((c) => c.entries.length === 0))
    throw new MusicSourceError('Apple Music', 'No Apple Music chart could be read');
  return rankAcrossCharts(charts, limit);
}

// ------------------------------------------------------------------- shared

/** One hit per source+id, and one per title+artist — Deezer and iTunes list the same song. */
export function dedupeHits(hits: MusicHit[]): MusicHit[] {
  const seen = new Set<string>();
  return hits.filter((h) => {
    const keys = [
      `${h.source}:${h.id}`,
      `${h.title
        .toLowerCase()
        .replace(/\s*\(.*?\)\s*/g, '')
        .trim()}|${h.artist.toLowerCase()}`,
    ];
    if (keys.some((k) => seen.has(k))) return false;
    for (const k of keys) seen.add(k);
    return true;
  });
}

/** Alternates two lists, so a mixed search shows both kinds near the top. */
export function interleave<T>(a: T[], b: T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) out.push(a[i]!);
    if (i < b.length) out.push(b[i]!);
  }
  return out;
}

async function getJson<T>(url: string, fetcher: Fetcher, source: string): Promise<T> {
  let response;
  try {
    response = await fetcher.http.request(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      ...(fetcher.signal ? { signal: fetcher.signal } : {}),
      timeoutMs: 15_000,
      maxResponseBytes: 4 * 1024 * 1024,
    });
  } catch (error) {
    throw new MusicSourceError(
      source,
      `Could not reach ${source}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (response.status === 429)
    throw new MusicSourceError(
      source,
      `${source} is rate-limiting this lab — try again in a minute`,
      429,
    );
  if (response.status !== 200)
    throw new MusicSourceError(source, `${source} answered ${response.status}`, response.status);
  try {
    return JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8')) as T;
  } catch {
    throw new MusicSourceError(source, `${source} answered something that is not JSON`);
  }
}
