import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Readable } from 'node:stream';
import { GuardedHttpClient, loadSsrfPolicy } from '@homelab/http-client';
import { HttpBlockedError, type HttpClient } from '@homelab/tool-sdk';
import {
  BEAT_GENRES,
  type ImportedMusic,
  type MusicHit,
  type MusicList,
  type MusicRights,
  type MusicSource,
  type MusicTrendingList,
} from '@homelab/shared';
import {
  GLOBAL_STOREFRONTS,
  MusicSourceError,
  appleGlobalChart,
  dedupeHits,
  deezerChart,
  deezerTrack,
  interleave,
  itunesTrack,
  openverseTrack,
  searchDeezer,
  searchItunes,
  searchOpenverse,
  type Fetcher,
} from '@homelab/music-providers';
import { ArtifactsService } from '../artifacts/artifacts.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

const MAX_TRACK_BYTES = 25 * 1024 * 1024;
const CACHE_MS = 10 * 60 * 1000;
const CACHE_MAX = 300;

/** What each audio container starts with — the declared type is not trusted. */
export function sniffAudio(bytes: Buffer): { mimeType: string; ext: string } | null {
  if (bytes.length < 12) return null;
  if (
    bytes.subarray(0, 3).toString('latin1') === 'ID3' ||
    (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
  )
    return { mimeType: 'audio/mpeg', ext: 'mp3' };
  if (bytes.subarray(4, 8).toString('latin1') === 'ftyp')
    return { mimeType: 'audio/mp4', ext: 'm4a' };
  if (bytes.subarray(0, 4).toString('latin1') === 'OggS')
    return { mimeType: 'audio/ogg', ext: 'ogg' };
  if (bytes.subarray(0, 4).toString('latin1') === 'fLaC')
    return { mimeType: 'audio/flac', ext: 'flac' };
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WAVE'
  )
    return { mimeType: 'audio/wav', ext: 'wav' };
  return null;
}

/**
 * The editor's song search, charts and import (docs/editor.md, Music).
 *
 * Searches answer from a short in-memory cache: Openverse's anonymous tier is
 * rate-limited, and a debounced search box re-asks the same words often. An
 * import never takes a URL from the browser — it re-reads the track from its
 * source by id (Deezer's preview links are signed and expire anyway), fetches
 * it through the guarded client, sniffs that it is audio, and stores it with
 * who made it and under what licence. The same song imported twice is the
 * same file.
 */
@Injectable()
export class MusicService {
  private readonly logger = new Logger(MusicService.name);
  /** Built from the SSRF policy, as every API module that reaches out does. */
  private readonly http: HttpClient = new GuardedHttpClient({ policy: loadSsrfPolicy() });
  private readonly cache = new Map<string, { at: number; value: MusicList }>();

  constructor(
    private readonly artifacts: ArtifactsService,
    private readonly prisma: PrismaService,
  ) {}

  private get fetcher(): Fetcher {
    return { http: this.http };
  }

  search(q: string, rights: MusicRights, page: number): Promise<MusicList> {
    return this.cached(`search|${rights}|${page}|${q.toLowerCase()}`, async () => {
      const free =
        rights === 'copyrighted'
          ? null
          : this.settle('Openverse', searchOpenverse(q, this.fetcher, { page }));
      // iTunes only when Deezer fails or finds nothing — both list the same songs.
      const paid =
        rights === 'free'
          ? null
          : this.settle('Deezer', searchDeezer(q, this.fetcher, { page })).then(async (d) =>
              d.hits.length
                ? d
                : this.settle('iTunes', searchItunes(q, this.fetcher)).then((i) => ({
                    hits: i.hits,
                    warnings: [...d.warnings, ...i.warnings],
                  })),
            );
      const [f, p] = await Promise.all([free, paid]);
      return {
        hits: dedupeHits(interleave(p?.hits ?? [], f?.hits ?? [])),
        warnings: [...(f?.warnings ?? []), ...(p?.warnings ?? [])],
      };
    });
  }

  trending(list: MusicTrendingList, genre?: string): Promise<MusicList> {
    if (list === 'global') {
      // Deezer's worldwide chart first; Deezer serves nothing to some
      // countries (nova's Indian address gets `{"data":[]}`), and then the
      // songs charting across Apple Music storefronts stand in.
      return this.cached('trending|global', async () => {
        const deezer = await this.settle('Deezer', deezerChart(this.fetcher, { limit: 50 }));
        if (deezer.hits.length) return { ...deezer, note: "Deezer's worldwide chart" };
        const apple = await this.settle('Apple Music', appleGlobalChart(this.fetcher));
        return { ...apple, note: `Apple Music — the songs charting across ${GLOBAL_STOREFRONTS.length} countries` };
      });
    }
    if (list === 'beats') {
      const beat = BEAT_GENRES.find((g) => g.id === genre) ?? BEAT_GENRES[0];
      return this.cached(`trending|beats|${beat.id}`, () =>
        this.settle('Openverse', searchOpenverse(beat.query, this.fetcher, { pageSize: 20 })),
      );
    }
    // No-copyright picks: a spread of moods, since Openverse ranks by relevance, not plays.
    return this.cached('trending|free', async () => {
      const lists = await Promise.all(
        ['upbeat', 'happy', 'chill', 'cinematic'].map((q) =>
          this.settle('Openverse', searchOpenverse(q, this.fetcher, { pageSize: 12 })),
        ),
      );
      const hits = lists.reduce<MusicHit[]>((all, l) => interleave(all, l.hits), []);
      return { hits: dedupeHits(hits), warnings: [...new Set(lists.flatMap((l) => l.warnings))] };
    });
  }

  async import(source: MusicSource, id: string, actor: string): Promise<ImportedMusic> {
    const key = `${source}:${id}`;
    const existing = await this.prisma.client.artifact.findFirst({
      where: { status: 'READY', metadata: { path: ['music', 'key'], equals: key } },
      orderBy: { createdAt: 'desc' },
    });

    let hit: MusicHit | null;
    try {
      hit =
        source === 'openverse'
          ? await openverseTrack(id, this.fetcher)
          : source === 'deezer'
            ? await deezerTrack(id, this.fetcher)
            : await itunesTrack(id, this.fetcher);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : String(error));
    }
    if (!hit) throw new NotFoundException(`${source} no longer has that track`);
    if (existing) {
      return {
        artifactId: existing.id,
        filename: existing.filename,
        mimeType: existing.mimeType,
        durationSec: hit.isPreview ? 30 : hit.durationSec,
        hit,
      };
    }

    let response;
    try {
      response = await this.http.request(hit.audioUrl, {
        timeoutMs: 60_000,
        maxResponseBytes: MAX_TRACK_BYTES,
        maxRedirects: 5,
        headers: { accept: 'audio/*' },
      });
    } catch (error) {
      if (error instanceof HttpBlockedError)
        throw new BadRequestException(`That track's address was refused: ${error.message}`);
      throw new BadRequestException(
        `The track could not be downloaded: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (response.status !== 200)
      throw new BadRequestException(`${source} answered ${response.status} for the audio`);
    const bytes = response.body ?? Buffer.alloc(0);
    const sniffed = sniffAudio(bytes);
    if (!sniffed) throw new BadRequestException(`${source} served something that is not audio`);

    const filename =
      `${hit.artist} - ${hit.title}${hit.isPreview ? ' (preview)' : ''}`
        .replace(/[\\/:*?"<>|]+/g, ' ')
        .slice(0, 150) + `.${sniffed.ext}`;
    const artifact = await this.artifacts.upload(
      { filename, mimeType: sniffed.mimeType, kind: 'AUDIO', stream: Readable.from(bytes) },
      actor,
      MAX_TRACK_BYTES,
      {
        // Kept: a song on a timeline must outlive every sweep (docs/storage.md).
        kept: true,
        music: {
          key,
          source,
          id,
          title: hit.title,
          artist: hit.artist,
          license: hit.license,
          copyrighted: hit.copyrighted,
          attribution: hit.attribution,
          link: hit.link,
        },
      },
    );
    this.logger.log(
      `Imported ${hit.copyrighted ? 'copyrighted preview' : hit.license} "${hit.title}" by ${hit.artist} (${key})`,
    );
    return {
      artifactId: artifact.id,
      filename: artifact.filename,
      mimeType: artifact.mimeType,
      durationSec: hit.isPreview ? 30 : hit.durationSec,
      hit,
    };
  }

  /** A source that fails becomes a warning; the others still answer. */
  private async settle(name: string, work: Promise<MusicHit[]>): Promise<MusicList> {
    try {
      return { hits: await work, warnings: [] };
    } catch (error) {
      const message =
        error instanceof MusicSourceError
          ? error.message
          : `${name}: ${error instanceof Error ? error.message : String(error)}`;
      this.logger.warn(message);
      return { hits: [], warnings: [message] };
    }
  }

  private async cached(key: string, load: () => Promise<MusicList>): Promise<MusicList> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = await load();
    // A failed read is not remembered — the next ask tries again.
    if (value.warnings.length === 0 || value.hits.length > 0) {
      if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, { at: Date.now(), value });
    }
    return value;
  }
}
