# 41. A timeline is a document; export is a Job; one composition

Status: accepted
Date: 2026-09-27

## Context

The lab could make every ingredient of a short — Flow and Gemini clips,
music, speech, captions, ffmpeg cuts — but the only way to put them together
was a workflow graph. The operator asked for a CapCut-like editor: a
multi-track timeline, drag and drop from the lab's own files, preview, cut,
crop, text, and AI actions (generate, extend, music, beats, captions, silence
removal, reframe).

Three things could go wrong. An editor that renders its own preview in the
browser and exports through ffmpeg would show one picture and ship another.
An export that runs in the tab dies with the tab. And AI actions that call
providers from the page would skip admission, pools, outage parking and
checkpoints — everything a Job already is.

Research (2026-09-27): no open editor was worth embedding. OpenCut and
Omniclip (MIT) are ideas, not libraries; Diffusion Studio is non-commercial,
Twick and designcombo are source-available, etro is GPL, essentia.js and YOLO
are AGPL. Remotion 4.0.523 was already in the tree for `video.scene`, and its
free licence covers a lab this size.

## Decision

- **A timeline is a document** — `timelineSchema` in `packages/shared`,
  OpenTimelineIO-shaped: tracks in z-order, items in integer frames, media by
  artifact id, never URL. It lives on an `EditProject` row, saved by a
  compare-and-swap on `version` (a stale autosave is a 409, never an
  overwrite).
- **Every edit is a pure function** in `packages/timeline` (depends on
  `shared` only), because the dashboard has nowhere to put a test.
- **One composition.** `TimelineComposition` in
  `tools/editor-render/remotion/` is what the dashboard's Remotion Player
  previews and what `editor.render` exports. The dashboard imports it by a
  subpath export; `tools/editor-render` pins React to the dashboard's version
  so both resolve **one** `remotion` instance (two instances break every
  Remotion hook silently).
- **Export is a Job** (`editor.render`). `whyNotFfmpeg` picks the engine: a
  plain cut list is one ffmpeg filtergraph (`compileTimeline`); anything the
  filtergraph would draw differently — text, captions, overlays, transforms,
  crops, colour, keyframes, transitions — goes through Remotion, which reads
  the job's own files from a loopback server scoped to the render.
- **Every AI action is a Job.** Generation lands as a `pending` item holding
  its job ids, so a reload resumes it; Extend chains two jobs (a frame, then
  image-to-video). Analysis (`media.analyze`: silence, scenes, beats) answers
  times, and the timeline ops turn them into cuts, markers and captions. Tool
  choice and options are each tool's own generated form (ADR 0008's rule).
- **Files an editor project holds are kept** (`metadata.kept`), or ADR
  0027's sweeper would bin a clip mid-edit.

## Consequences

- A new video, music or voice tool appears in the editor's AI tab the day it
  is registered.
- The Remotion export costs a Chromium render — about 20 s for 2 s of 1080p
  locally; measure on nova before trusting the resource claim.
- Reframe runs in the browser on the MediaPipe face detector the gestures
  already ship; it needs the API's CORS (credentials) to read video pixels.
- If the lab ever outgrows Remotion's free licence, Revideo (MIT) is the
  replacement for the composition; the document and the ops do not change.
