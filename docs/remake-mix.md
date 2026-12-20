# Trending songs, remade

**Original** songs, each written from what a chart song is about. Since
2026-10-04 the lab makes **one a day** and joins them once they reach 45
minutes — template **`song-daily-to-phone`**, see *A song a day* below. The
weekly forty-minute mix, **`remake-mix-to-phone`**, is still in the catalogue
but its schedule is off: it spent 14 Flow clips a run.
- **Constants:** `packages/shared/src/remake.ts` (`REMAKE_SONGS`, `REMAKE_VOICE`, `REMAKE_LOOK`).
- **Songwriter:** `music.inspire` (`tools/research/src/music-inspire.ts`).
- **Post:** `remake.post` (`tools/research/src/remake.ts`).

## What "remade" means

You asked for the chart's songs with their lyrics remade (2026-10-03). The
lab takes **what a song says, never how it says it**:
- **Kept:** its story, its emotion, its genre, its energy and its kind of hook.
- **Never kept:** its words. Lyrics are never fetched. A line-by-line
  rewording is still that songwriter's song in law and to Content ID, so
  `music.inspire` is told never to quote or paraphrase the original. It
  writes new lyrics and a new title, and `sanitize` strips the song's and the
  artist's names from everything it returns.

## A song a day

The operator's call, 2026-10-04: "upload each song every day, and when the
45 min long song is ready then combine all of them". One run a day, no Flow:

1. `music.trending` reads the chart (25 songs). `music.pick` takes the highest
   one not picked in 60 days. It remembers its picks under `ctx.memory`
   `songs:picked`, and keeps titles only.
2. `music.inspire` writes the new song as below. It also picks a particle
   look (`particles`) that suits the song.
3. Gemini sings the song, which is mastered to −14 LUFS. Gemini also draws its
   picture.
4. ffmpeg `particles` animates the picture as a 10 s 16:9 loop, and
   `fitToAudio` lays it under the song.
5. `remake.post` (one-song mode) writes the post, ChatGPT designs the
   thumbnail, and it lands on the phone under **Songs**.
6. `songs.collect` (`tools/series/src/songs.ts`) copies the song's sound and
   loop into **kept** files, so the Bin never takes them, and remembers them
   under `songs:mix`. It answers `WAIT` until the songs since the last mix
   reach `targetMinutes` (45), and then `COMPILE`. The mix branch hangs off
   its `when: ['COMPILE']` edges:
   - The songs' sound is joined.
   - The first song's loop runs under it, **copied, never re-encoded**: 45
     minutes of 1080p is past ffmpeg's 15-minute budget on nova.
   - `media.chapters` and a mix post are added, and it lands on the phone
     under **Songs mix**.

   The mix's marker is the separate scope `songs:mix:compiled`. If the mix
   failed to build, its marker is not read back, so the next day builds it
   again.

A rejected daily song still counts towards the mix: the review does not gate
`collect`, so a song waiting on the phone never holds up the mix.

## A run (the weekly mix)

1. `music.trending` reads Apple Music's chart (storefront `in`) and keeps 14 songs. It saves no previews.
2. `music.inspire` runs once per chart song, in parallel, with web search.
   - Its output: a new song in Hindi, for the **one voice** in `REMAKE_VOICE`
     (stated in every prompt by code, so the mix sounds like one artist).
   - With `visuals` on it also writes the song's picture (in `REMAKE_LOOK`)
     and one small looping motion.
3. Each song is made into a video:
   - Gemini sings it (`apiwrapper.music`, pro).
   - ChatGPT draws its picture (`apiwrapper.image`, `chatgpt`).
   - Omni animates the picture into a 10 s clip whose first and last frames
     match, so it loops without a seam. The loop runs under its song (`fitToAudio`).
4. The song videos are joined, and so are the songs. The sound is mastered
   to −14 LUFS and put back under the film.
5. `remake.post` writes the title and description from the **new** titles
   and themes. If the model's answer is unusable, a plain post is used.
6. `media.chapters` reads the real song lengths into the description, and
   ChatGPT designs the thumbnail from song 1's picture (`apiwrapper.thumbnail`).
7. The mix lands on the phone's Review tab under **Songs**.

## Lyrics on screen

Not yet. A generated song comes with no timing, so any line burned in would
land in the wrong place. Synced lyrics need a timing pass first, and that is
the next step.

## Capacity

Each run uses:
- **Flow:** 14 clips.
- **Gemini:** 14 songs, sung, about 3 minutes each. The Gemini lane runs two
  at once, so allow about half an hour for the music.
- **ChatGPT:** 14 pictures.

Run it weekly: the chart moves slowly.
