/**
 * A remake mix (docs/remake-mix.md): about forty minutes of **original** songs,
 * each written from what one of the week's chart songs is about — its story,
 * emotion, genre and energy — never from its words.
 *
 * The operator asked for the chart's songs with their lyrics remade
 * (2026-10-03). The words of a song are its writer's, and a line-by-line
 * rewording is still that song to the law and to Content ID, so the lab never
 * fetches lyrics: `music.inspire` reads what each song is about with web
 * search and writes new words, and strips the song's and the artist's names
 * from everything it returns.
 */

/** Songs in a mix — a sung Gemini track runs about three minutes, so fourteen is about forty minutes. */
export const REMAKE_SONGS = 14;

/** YouTube normalises playback to about −14 LUFS. */
export const REMAKE_LOUDNESS_LUFS = -14;

/** The one singer every song in a mix is written for, so the mix sounds like one artist. */
export const REMAKE_VOICE =
  'one warm, clear adult female lead vocalist with a soft, modern Bollywood pop tone, close-miked and intimate, light natural reverb, no autotune warble';

/** The look every song's picture shares, so the mix reads as one album rather than fourteen guesses. */
export const REMAKE_LOOK =
  'cinematic high-detail digital illustration, rich colour, soft volumetric light, shallow depth of field, a wide 16:9 landscape frame, no text, no letters, no logos, no real or famous people';
