# Editor

A CapCut-style editor in the dashboard (**Editor** in the sidebar). The design
is ADR 0041; this page is how it works.

## Layout

- **Left** — *Media* (the lab's file library: drag a tile onto the timeline,
  or `+` to add at the playhead; *Import from computer*, or drop files from the
  desktop anywhere on the timeline — they upload into Files first), *Text*
  (title, subtitle, lower-third presets), *AI*.
- **Middle** — the preview: Remotion's Player running the export's own
  composition. Drag on the picture to move the selected item, scroll to
  scale it. **Full screen** (the button, `F`, or a double-click) is CapCut's:
  the picture fitted to the screen, a control bar (seek bar, play, ±1 s,
  timecode) that fades after 2.5 s of stillness while playing; click the
  picture to play or pause, Esc to leave.
- **Right** — the inspector: speed, volume, fades, position, crop, colour,
  text style, caption style, transition to the next clip. Nothing selected
  shows the project (aspect, background, shortcuts).
- **Bottom** — the timeline: tracks (video, overlay, text, captions, audio;
  mute, hide, lock), clips with filmstrips and waveforms, the ruler, beat and
  scene markers, the playhead. Drag to move (across tracks too), drag an edge
  to trim; everything snaps to clip edges, the playhead and markers.
  **The wheel zooms** around the frame under the pointer; Shift+scroll pans,
  and the wheel over the track headers scrolls the tracks. The bar above the
  tracks has − / slider / + / **Fit** (the buttons zoom around the
  playhead). The playhead drags by its whole line, not only its head.

- **Music** (left) — three views, every song addable with **+** (at the
  playhead) or by dragging it onto any lane:
  - **Search** — any song, artist or mood. *No copyright* is Openverse
    (Jamendo, ccMixter, Freesound, Wikimedia): whole recordings under licences
    that allow commercial use **and** adaptation (a song under a video is an
    adaptation, so CC BY-ND is excluded). *Copyrighted* is Deezer, iTunes as
    the fallback: any song in the world, but only its **30-second preview** —
    no API sells the whole track, and YouTube and Instagram offer song audio
    through none at all (taking it from their players breaks their terms).
  - **Trending** — *Global* (Deezer's worldwide chart; Deezer serves nothing
    to some countries — nova's Indian address gets `{"data":[]}` — so then it
    is the songs charting across eight Apple Music storefronts, ranked by
    place and spread, `appleGlobalChart`), *No copyright* (a
    spread of moods; Openverse ranks by relevance, not plays), *By country*
    (the `music.trending` chart, with **Make a track like this**).
  - **Beats** — no-copyright beats by genre (`BEAT_GENRES`).

  Each song has **Full** and **30s**: Full places the whole recording, 30s
  its first thirty seconds (the whole file is imported, so dragging the
  clip's end lengthens it). A copyrighted song only ever has its 30-second
  preview, so its Full is disabled and says why. A drag places Full.

  `GET /editor/music/search`, `/trending` and `POST /editor/music/import`
  (`apps/api/src/editor/music.service.ts`, parsers in
  `packages/music-providers`, cached ten minutes — Openverse's anonymous tier
  is rate-limited and refuses more than 20 a page). An import never takes a
  URL from the browser: it re-reads the track by id (Deezer's preview links
  are signed and expire), fetches it through the guarded client, sniffs that
  it is audio, and stores it `kept` with `metadata.music` — the same song
  twice is the same file. The clip carries `credit` (title, artist, licence,
  attribution): **©** or the CC licence shows on it, and the export dialog
  warns about copyrighted songs (a published video is muted or claimed) and
  lists CC credits to paste into the description. **Make a track like this**
  (✨ on a copyrighted song): the song's tempo is measured (`media.analyze`
  beats, chart songs only) while
  `music.inspire` asks Antigravity, web search on, what the song is about and
  how it feels — then writes an **original** prompt and **original lyrics** in
  that emotion (never the song's words or name; `sanitize` strips them if the
  model slips). *Instrumental* drops the lyrics. Antigravity away: genre and
  tempo alone.
- **Script** (left) — this video's script when it was made from an idea
  (hook, story, each scene's words and voice line; click a scene to find it),
  otherwise your saved ideas with **Use in this video** (its scenes are
  appended, `appendStoryboard`) or **Make a video**. Below that, text-based
  editing: *Transcribe this clip* (local
  `stt.local`, once per source — every piece cut from it shares the words),
  then click a word to jump there, shift-click to pick a stretch, and *Cut*
  (or Delete). The words and the pause around them come out; undo brings
  them back (`cutWords`).

## Scenes and captions

- **Scenes** (left, first tab on a project made from an idea) — the main
  track scene by scene: generate the next one, or all, regenerate any with its
  prompt as edited now, restore the old clip if a regeneration fails, voice the
  storyboard's lines. A clip made by a job keeps its recipe (`origin`).
- **Auto captions** (Text tab, top) — one press captions the whole video, or
  the selected clips: local `stt.local`, word-timed, in four styles (a style
  change restyles every caption). A source is transcribed once; the Script
  tab reuses the words.

## Text, fonts and caption designs

- **Fonts:** fifteen open-licence faces (`TEXT_FONTS`, TTFs in
  `tools/editor-render/fonts/`, served at `GET /editor/fonts/:file`). The Player
  loads them, the Remotion export loads them from its loopback server, and
  libass gets the directory as `fontsdir` — all three draw the same face. An ASS
  size is the CSS size × the font's `assScale` (its Windows line height over its
  em), measured frame against frame; outlines are halved because CSS centres a
  stroke and libass draws it outside.
- **Titles:** font, weight, italic, uppercase, spacing, alignment, outline,
  box, shadow or glow — and twelve **looks** (`TEXT_LOOKS`: Impact, Neon,
  Comic, Elegant…) in the Text tab and the inspector.
- **Caption designs:** twelve (`CAPTION_DESIGNS`) — line, karaoke, highlight
  box, word-by-word reveal, one word at a time — each data the Player, the
  export and libass all read (`captionFrame` decides what shows when).

## Look and motion

- **Colour** — ten presets (`COLOR_PRESETS`: Vivid, Warm, Cool, Vintage,
  Fade, Noir, Mono, Punch, Dream) and sliders for brightness, contrast,
  saturation, warmth, mono and hue. A look is numbers the composition turns
  into one CSS filter (`cssFilterOf`), so preview and export match; any look
  sends an export to Remotion.
- **Animate** — a graph you edit: click to add a key, drag a key in time and
  value, double-click to delete, drag the playhead line; the Value slider edits
  or makes the key under the playhead. Sounds get *Volume over time* and **Duck
  under voice** (`duckUnder`). Keys show as diamonds along the clip. Before:
  keyframes per property (X, Y, scale, rotate, opacity,
  volume): *Add key* at the playhead, easing per key, a curve of the whole
  item drawn by the same `valueAt` the renderer uses. Once a property has
  keys, its slider edits the key at the playhead (auto-key). Motion presets
  — zoom in/out, pan left/right, punch — write ordinary keys (Ken Burns on a
  still).

Right-click a clip (or a selection) for Split, Duplicate, **Detach audio**,
Delete. Drag a track's grip to reorder tracks (lower draws on top). Every
border between the panes drags, and the sizes are remembered.

Shortcuts: Space play · F full screen · S split · Delete delete and close the gap (Alt keeps
it) · ⌘Z / ⇧⌘Z · ⌘D duplicate · ←/→ a frame (⇧ a second) · Esc deselect.

## The document

`timelineSchema` (`packages/shared/src/timeline.ts`) on an `EditProject` row.
Frames, not seconds. Media by artifact id. Autosave is a PUT with the
`version` it was edited against; a 409 means another tab saved first, and the
editor stops saving and offers to load the newer version.

Every edit is a pure op in `packages/timeline` — `split`, `trimStart`,
`moveItem`, `deleteItems({ripple})`, `applyKeepRanges`, `cutToBeats`,
`captionsFromWords`, `reframeKeyframes`, `resolvePending`… — tested there.
Undo is snapshots; a drag or a slider is one step.

## AI actions

The AI tab opens with every section collapsed. All of them are Jobs (Jobs page, retries, outage parking, Files).

| Action | How |
|---|---|
| Generate clip | Any enabled text-to-video tool, its own form; a camera preset (`CAMERA_PRESETS`) is appended to the prompt. Lands at the playhead as a pending item. |
| Extend clip | The clip's closing frame — `ffmpeg lastFrame` when it plays to its end (a timestamp seek to the final frame lands past the picture on generated clips and writes nothing), else `extractFrame` just inside the cut (`extendFrameInput`) — then an image-to-video tool; inserted after the clip. |
| Make music / Voiceover | Music or TTS tools, onto an audio track. |
| Beats | `media.analyze` beats → beat markers; *Beat sync* lays the selected (or main-track) clips cut on the beat. |
| Auto captions | `stt.local` → word timings (interpolated from segments) → karaoke captions over the clip. |
| Remove silences | `media.analyze` silence → keep ranges → cuts and closes the gaps. Undo restores. |
| Split at shot changes | `media.analyze` scenes → splits. |
| Auto reframe | In the browser: MediaPipe faces over sampled frames → a smoothed pan that covers the frame. |
| Storyboard shots | From the Ideas page: each shot a placeholder with *Generate*. |

A pending item keeps its job ids; closing the tab loses nothing. A failed one
stays on the timeline, red, with *Try again*.

## Nova

Nova can use the editor (`apps/api/src/nova/toolbox.ts`): **make_edit** puts
finished files — artifact ids from jobs she ran — end to end with an optional
music bed and title, and answers with the project link (free: it renders
nothing); **export_edit** renders a project and asks first; **list_edits**
lists them.

## Export

**Export** queues `editor.render` with the saved timeline (it refuses while
anything is still generating). The tool picks **ffmpeg** when it can draw the
timeline — one picture track of cuts, sound, speed, audio fades, and titles and
captions, which libass burns from an `.ass` file (`ass.ts`: pop, fade and
slide-up titles, boxes, karaoke) at encode speed. Anything else — overlays,
transforms, crops, colour, keyframes, transitions, typewriter or rotated
titles — renders through **Remotion** in Chromium, frame by frame: about a
frame a second at 1080p on nova, so a 40-second video takes ~15 minutes there;
a **draft** renders at half size. The job's metadata says which engine and why.
Remotion's per-frame limit is 180 s: one slow seek on nova once hung a render
at "40%" under the 30 s default and failed it. The
file lands in Files. MP4 (H.264) or WebM (VP9), final or fast draft.

## Media helpers

`GET /artifacts/:id/probe`, `/waveform`, `/filmstrip?frames=N` — made on first
ask with ffmpeg and cached beside the file, like posters.
