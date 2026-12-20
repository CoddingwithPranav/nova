import { z } from 'zod';

/**
 * Music the editor can search and put on the timeline (docs/editor.md, Music).
 *
 * Two kinds, always told apart: **free** tracks are whole Creative Commons
 * recordings from Openverse (which indexes Jamendo, ccMixter, Freesound and
 * Wikimedia) and may be published with their attribution; **copyrighted**
 * songs are Deezer's or iTunes' 30-second previews — any song in the world,
 * but a published video carrying one is muted or claimed. The operator may
 * still use one (2026-09-27); the timeline marks it © and the export warns.
 */

export const MUSIC_SOURCES = ['openverse', 'deezer', 'itunes'] as const;
export type MusicSource = (typeof MUSIC_SOURCES)[number];

export const MUSIC_RIGHTS = ['all', 'free', 'copyrighted'] as const;
export type MusicRights = (typeof MUSIC_RIGHTS)[number];

/** Genres offered as no-copyright beats — each an Openverse query. */
export const BEAT_GENRES = [
  { id: 'hiphop', label: 'Hip hop', query: 'hip hop' },
  { id: 'lofi', label: 'Lo-fi', query: 'lo-fi' },
  { id: 'trap', label: 'Trap', query: 'trap' },
  { id: 'drill', label: 'Drill', query: 'drill' },
  { id: 'electronic', label: 'EDM', query: 'electronic' },
  { id: 'cinematic', label: 'Cinematic', query: 'cinematic' },
  { id: 'chill', label: 'Chill', query: 'chill' },
  { id: 'upbeat', label: 'Upbeat', query: 'upbeat' },
] as const;
export type BeatGenre = (typeof BEAT_GENRES)[number]['id'];

export const MUSIC_TRENDING_LISTS = ['global', 'free', 'beats'] as const;
export type MusicTrendingList = (typeof MUSIC_TRENDING_LISTS)[number];

export const musicHitSchema = z.object({
  source: z.enum(MUSIC_SOURCES),
  /** The source's own id — what an import re-resolves, never a client-supplied URL. */
  id: z.string().min(1).max(200),
  title: z.string(),
  artist: z.string(),
  durationSec: z.number().nullable(),
  artworkUrl: z.string().nullable(),
  /** Streamable in the browser for listening before adding. */
  audioUrl: z.string(),
  copyrighted: z.boolean(),
  /** A 30-second preview rather than the whole recording. */
  isPreview: z.boolean(),
  /** `CC BY 4.0`, `CC0`, or `©`. */
  license: z.string(),
  /** The credit a CC licence requires, ready to paste into a description. */
  attribution: z.string().nullable(),
  link: z.string().nullable(),
  genre: z.string().nullable(),
});
export type MusicHit = z.infer<typeof musicHitSchema>;

export const musicSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  rights: z.enum(MUSIC_RIGHTS).default('all'),
  page: z.coerce.number().int().min(1).max(20).default(1),
});

export const musicTrendingQuerySchema = z.object({
  list: z.enum(MUSIC_TRENDING_LISTS).default('global'),
  genre: z.string().max(40).optional(),
});

export const musicImportSchema = z.object({
  source: z.enum(MUSIC_SOURCES),
  id: z.string().min(1).max(200),
});

export interface MusicList {
  hits: MusicHit[];
  /** A source that failed, named — the others still answered. */
  warnings: string[];
  /** Where a chart came from, for its footer — "Deezer's worldwide chart". */
  note?: string;
}

/** What an import answers: the stored file, shaped for the timeline. */
export interface ImportedMusic {
  artifactId: string;
  filename: string;
  mimeType: string;
  durationSec: number | null;
  hit: MusicHit;
}
