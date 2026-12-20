# Media nodes

| Node | Id | Runs |
|---|---|---|
| FFmpeg | `ffmpeg` | locally, bundled binary |
| Thumbnail Builder | `thumbnail.build` | locally, libvips |
| Pexels | `pexels` | hosted |
| Unsplash | `unsplash` | hosted |

## FFmpeg

Seventeen operations: convert, trim, crop, resize, extract audio, replace
audio, mix audio, concatenate, burn in subtitles, extract a frame, extract the
last frame, normalise loudness, change frame rate, loop to a length,
crossfade-join audio, loop with a crossfaded seam, and join portrait clips into
one landscape film. A **general** media node, not a YouTube-specific one — the
pipeline uses four of them and the rest are the same twenty lines with different
arguments.

### Looping, and the two ways to do it

Long-form background video is a short clip repeated, not a long generation:
twenty minutes of generated video is hours of GPU and a hundred times the
quota.

| Operation | What it does | Cost |
|---|---|---|
| `loopTo` | `-stream_loop -1` then `-t <seconds>` | **stream copy** — no re-encode |
| `seamlessLoop` | crossfades the tail onto the head | re-encodes; that is the price of the seam |
| `crossfadeConcat` | `acrossfade` between N audio inputs | re-encodes the audio |

`loopTo` covers both directions of §16 in one command: a source shorter than
the target repeats, a longer one is trimmed, by the same `-t`. **`-stream_loop`
must come before `-i`** — after the input ffmpeg accepts it and does nothing
with it, so the output is one copy of the source, which looks exactly like a
working operation.

### `particles` — a still that moves, with no video model

One picture in, a silent 10 s H.264 clip out, at 9:16 or 16:9. It is how
every Short but LittHam's, the daily song and the lofi mix get a picture that
moves without Flow (2026-10-04).
- **The still** is scaled to twice the frame and run through `zoompan` on a
  sine: in, then back out, over the whole clip. At 1× the crop's whole-pixel
  rounding judders.
- **The particles** are drawn in Node (`tools/media/src/particles.ts`):
  seeded, at a third of the frame's size, piped to ffmpeg as raw RGB on
  stdin, scaled up and blended with `screen`. Black in the layer means "no
  particle".
- **No seam.** Every path is periodic over the clip: a falling particle wraps
  a whole number of times, and a sway and a twinkle run whole cycles. So the
  loop can sit under a four-minute song with `fitToAudio`. `particles.test.ts`
  draws frame N and checks it is frame 0.
- **Ten presets**, `PARTICLE_PRESETS` in `shared`. An unknown name is `bokeh`.
- **Cost:** about 15 s per 10 s clip on a desktop. Expect 2–3 min on nova's
  two cores.

### `padToLandscape` — portrait parts, one 16:9 film

For the arc compilation (ADR 0036). Each input is centred, height-fitted, on a
blurred and enlarged copy of itself filling a 1920×1080 frame (`width`/`height`
override it), and the results are joined.

It uses the concat **filter**, not the demuxer, and normalises each stream
first — `setsar=1`, `fps=30`, `format=yuv420p` on the video and
`aformat=sample_rates=48000:channel_layouts=stereo` on the audio — because the
parts were rendered on different days and need not share a frame size or a
rate. The demuxer would refuse them, or worse, accept them and produce a file
that plays wrong after the first join.

Landscape is the point, not a preference: YouTube files any vertical video
under three minutes on the Shorts shelf whatever its length, so four 30-second
portrait Shorts concatenated would be a two-minute Short competing with its own
parts.

`crossfadeConcat` exists because butt-joining generated audio segments leaves
an audible seam at every join: phase and room tone do not match across a
model's runs. Five four-minute segments make a twenty-minute track and four
joins.

### Nothing large is ever a Buffer

Inputs stream from object storage into a per-job temp directory, ffmpeg reads
and writes files there, and the output streams back out. A 2 GB video passes
through a worker whose heap is a fraction of that.

The temp directory is removed in a `finally` on **every** path — success,
failure, timeout, cancellation. A job that leaves gigabytes behind fills the
disk in a week of scheduled runs.

### `execa` + `ffmpeg-static`, not `fluent-ffmpeg`

`fluent-ffmpeg` is **archived** — repository flag set, 419 open issues — and
even when maintained it hid the argument list behind a builder whose output
could not be asserted. What is actually wanted is an argv array, an
`AbortSignal` and a stderr stream, all of which `execa` gives directly.

So `args.ts` is pure and separately testable: **the arguments are the unit under
test**, and running the binary is a different concern. `FFMPEG_PATH` overrides
the bundled binary, following the precedent `BROWSER_EXECUTABLE_PATH` sets — a
machine with a hardware-accelerated build should use it.

### Details that are not obvious

- **`-ss` goes before `-i`.** Seeking after the input decodes everything it is
  about to discard; on a long video that is minutes versus seconds.
- **`lastFrame` seeks from the end and lets the frames overwrite.** `-sseof -1`
  (an input option, so before `-i`) lands one second before the end, and with
  `-update 1` and no `-frames:v` every decoded frame replaces the single output
  until the last one stands. `-frames:v 1` there would give the *first* frame of
  the final second, and an ffprobe timestamp lands past the end of a
  variable-frame-rate clip. This is what lets the cartoon template animate each
  scene from the closing frame of the one before.
- **`scale` uses `-2`, not `-1`,** for the free dimension. H.264 requires even
  dimensions and an odd one fails the encode outright.
- **`replaceAudio` copies the video stream.** Re-encoding costs a generation of
  quality and ten minutes of CPU for a change that touches no video frame.
  `-shortest` matters too: narration is routinely shorter than the footage.
- **`amix` gets `normalize=0`.** ffmpeg's default divides every input by the
  input count, so narration over music comes out at half the requested level for
  both.
- **`loudnorm`, not peak normalisation.** EBU R128 is what a listener notices and
  what every platform measures. `-14 LUFS` is the streaming convention.
- **Subtitles are burned in.** Social video is watched muted, where a soft
  subtitle track is simply never displayed.
- **Arguments are an array, never a shell string.** A filename with a space or a
  quote turns a string into a broken command or an injection. The one exception
  is the `subtitles=` filter, which parses its own argument — so that path is
  escaped explicitly, and tested.

Progress comes from ffmpeg's `time=` on stderr against the source duration, so a
ten-minute encode is visibly working rather than apparently stuck. `ctx.signal`
kills the child; a cancelled job does not keep encoding.

`resources: { cpuCores: 2, memoryMb: 1000 }` — encoding saturates whatever cores
it is given, and admission rations it like any other local work.

## Thumbnail Builder

Resize, crop, caption, place a logo, export JPEG/PNG/WebP. **Not image
generation** — that is separate work with a GPU budget of its own.

`sharp` alone. `@napi-rs/canvas` would give real typography and is a second
native binary on a machine short of memory; for text on a rectangle, an SVG
overlay costs nothing extra. The text layer is a full-canvas SVG, so SVG does
the wrapping and alignment and nothing here measures a glyph.

The title is XML-escaped — libvips fails the whole render on invalid SVG, over
an `&` a person is entitled to type — wrapped on an approximation of glyph width,
and capped at four lines so a long title cannot cover the image. The plate behind
the text defaults to translucent black, because a thumbnail is seen over
unpredictable footage.

## Pexels and Unsplash

One factory, two nodes, behind `StockProvider` in `packages/stock-providers`.

**Searching never downloads.** A search returns metadata and preview URLs; a
separate `download` operation fetches exactly one chosen asset. Pulling twenty
full-resolution videos to answer a query would spend the rate limit, the disk
and several minutes on nineteen assets nobody wanted.

### Two API quirks that read as broken credentials

- **Pexels sends the key in a bare `Authorization` header, with no `Bearer`.**
  Every other provider in this repo uses `Bearer`, and sending it here fails with
  a 401 that looks exactly like a wrong key.
- **Unsplash uses `Authorization: Client-ID <key>`,** and returns **403 for both
  a spent rate limit and a bad key** — the `x-ratelimit-remaining` header is the
  only way to tell them apart. The node does.

### Unsplash's download ping is mandatory

Every *use* of a photo must request its `links.download_location`. It is a pure
event endpoint that increments a counter, it is a condition of the API terms, and
**skipping it is the single most common reason production access is revoked.**

`noteDownload` exists for exactly this and fires **after** the bytes arrive, so a
failed download is not counted as a use. It is best effort — the terms ask for
the request, not a guarantee it was received, and failing the job over a counter
would throw away work that succeeded. It does count against the hourly budget.

### Attribution travels with the asset

`author`, `sourceUrl`, `attribution` and `provider` are on every result **and are
written onto the artifact's metadata** on download, so the credit survives into
the finished video's provenance rather than being something a workflow author has
to remember. Unsplash's credit links carry the UTM parameters its guidelines ask
for.

## Rate limits

| Service | Free limit |
|---|---|
| Pexels | 200 req/hour, 20 000/month |
| Unsplash | **50 req/hour on a demo app**; 5 000 with production access, which is granted by review |

Pexels caps a page at 80 results and Unsplash at 30; both are clamped rather than
passed through, because over the ceiling is an error and not a truncation.

## Security notes

- Every fetch, including the CDN download, goes through `ctx.http` — so the size
  cap, the redirect limit and cancellation all apply.
- Downloads are streamed to storage and capped at 512 MB.
- The FFmpeg node executes a bundled binary with an argv array and never a
  shell. Filenames come from artifact rows, not from user input, and are
  sanitised into the temp directory regardless.
