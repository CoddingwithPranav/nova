# Lofi mixes

A peaceful lofi mix of about twenty minutes, made from one plan and sent to
the phone for review. Template: **`lofi-mix-to-phone`**. Contract:
`packages/shared/src/lofi.ts`. Plan node: `lofi.plan` (`tools/research/src/lofi.ts`).
Chapters: `media.chapters` (`tools/media/src/chapters.ts`).

## Why a mix, not one long song

This was the operator's call (2026-10-02), on the research behind it:
- Lofi channels publish several separate tracks in one mood.
- A single AI generation twenty minutes long drifts and repeats.
- YouTube's 2025 **inauthentic content** policy demonetises "mass-produced,
  generic, repetitive" uploads. Original lofi with original visuals, disclosed
  as AI and visibly curated, still earns.

So every mix is **planned**, its tracks are **distinct**, and the channel posts
two or three times a week rather than daily.

## The plan

`lofi.plan` asks Antigravity, with web search on, for one `LofiMix`:
- **One mood and one scene.**
- **A shared sound:** a tempo band no wider than 8 BPM inside 65–92 (72–80 is
  the heart of lofi), and a family of related keys.
- **An ambience** (rain, café murmur…) that every track carries.
- **An energy arc:** settle in, then a focused plateau, then wind down.
- **Seven tracks**, each with its own title, key, BPM, **lead instrument**,
  texture and full music prompt. Every prompt carries the shared signature —
  jazz harmony (maj7, min9, sus), dusty drums, warm bass, tape and vinyl, the
  ambience — and ends "Strictly instrumental: no vocals…".

`lofiMixProblems` refuses a careless plan, and the node then asks again. The
plan is refused for:
- a repeated title;
- a track outside the tempo band;
- a band wider than 12 BPM;
- one lead on more than a third of the tracks;
- any prompt that does not rule out a voice.

The channel's last eight mixes are remembered (`ctx.memory`, scope
`lofi:<channel>`), so a mood, a title or a lead does not come round again.

## Measured (2026-10-03, on nova)

**Length.** One Gemini `pro` track, from a lofi prompt in this style, ran
**176 s** and **172 s**. Seven tracks less six 3 s crossfades is about
**20 minutes**, so `LOFI_TRACKS` is 7.

**Loudness.** The raw tracks read −13.1 and −12.2 LUFS. The mix is mastered to
**−14 LUFS**, YouTube's playback level.

**Vocals.** `stt.local` heard no voice in either track. It wrote "you." for
one and "music playing" for the other, which is Whisper's own wording for
music with nothing sung.

## The picture

The channel's **character** is drawn once as a sheet (`apiwrapper.character`,
series `lofi`) and is the same in every mix. Each run:
1. Gemini draws the character into this mix's scene.
2. *(Before 2026-10-04.)* Flow animated that picture with the **same image as the Start and the End
   frame** (the gateway's Frames End slot, 2026-10-02). The 8 s clip returns
   to where it began, so it loops without a seam.
3. ffmpeg `fitToAudio` loops the clip under the whole mix.

The thumbnail is **designed by ChatGPT** (`apiwrapper.thumbnail`) from the
scene, with two to four words spelled exactly, then cropped to 1280×720 by
`thumbnail.build`. The code-drawn title it replaced was legible and dull
(operator, 2026-10-03).

## The post

`media.chapters` reads each generated track's real length and writes
`00:00 Title` lines, with the crossfades taken off, into the YouTube
description. The kit carries:
- the title and tags;
- a disclosure line: "Music and visuals generated with AI, composed and
  curated for this channel";
- the settings *Altered content: Yes* and *Not made for kids*.

The review lands in the phone's Review tab under **Lofi**.

**Since 2026-10-04 the loop is drawn locally**, with no Flow (only LittHam
uses Flow). ffmpeg `particles` makes a slow breathing zoom with rain drifting
over the scene. Every motion is a whole number of cycles in 10 s, so the loop
has no seam.
