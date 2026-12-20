# Audio nodes

Speech in, text out. Text-to-speech lives with the other Kaggle generation
nodes — see [Kaggle generation](kaggle.md) — because it runs on Kaggle's GPUs
rather than this machine.

| Node | Id | Direction | Runs |
|---|---|---|---|
| Speech to Text | `stt.transcribe` | speech → text | Groq (hosted) |

## Speech to Text

### Purpose

Transcribe an audio or video file, with per-segment timings suitable for
subtitles.

Hosted rather than local: Whisper on this machine would claim VRAM the scheduler
has to ration for work with no alternative, and Groq runs the same model far
faster than the lab can.

### Inputs

| Field | Notes |
|---|---|
| `apiKey` | `groq` credential. |
| `file` | A file reference from an upstream node. A bare id, `{id}` or `{artifactId}` all work. |
| `model` | `whisper-large-v3-turbo` (fastest) or `whisper-large-v3` (most accurate). |
| `language` | Optional. Detected otherwise. |
| `prompt` | Names and jargon to spell correctly, ~224 tokens. |
| `segments` | Per-segment timings. On by default. |

### Output

```jsonc
{ "text": "…", "language": "english", "duration": 754.2,
  "segments": [{ "start": 0, "end": 4.1, "text": "This is" }] }
```

### It streams the upload

The multipart body is written by hand rather than with `FormData`, because
`FormData` and `Blob` want the bytes in memory and a 90-minute recording is
exactly the case this node exists for. The file arrives from object storage as a
stream and leaves as one; only a few hundred bytes of headers are buffered.

The size limit is checked against the artifact's **recorded size before the
upload starts**. Discovering it after several minutes of transfer is the same
failure, arriving later and having cost bandwidth to reach.

### Rate limits

Verified 2026-08-28: Whisper on Groq's free tier is 20 RPM, 2 000 RPD, 7 200
audio-seconds per hour. Files are capped at 25 MB free / 100 MB dev; this node
enforces 25 MB and suggests compressing with FFmpeg first — speech survives a
low bitrate perfectly well.

Groq is one of the few providers that reliably sends `Retry-After` on a 429. The
node reports the wait and raises a transient error rather than sleeping: a tool
that sleeps through a rate limit holds its resource reservation to do nothing,
blocking every other job that needs it.

### Limitations

- One provider. It sits behind the ordinary credential mechanism, so a second is
  an endpoint and a credential type rather than a rewrite.
- `distil-whisper-large-v3-en` has been removed from Groq's listing and is not
  offered.

## Speech to Text (Local) — `stt.local`

The lab's own Whisper: the `stt` container Nova hears through (speaches,
faster-whisper, int8 on the CPU). Free and private; `stt.transcribe` on Groq is
faster and more accurate on long multilingual audio.

- **Models** `Systran/faster-whisper-base` (default, multilingual), `-tiny`,
  `-small` (most accurate, slowest — roughly real time on two cores) and
  `-tiny.en`, which Nova already holds. A model the container lacks answers
  404 "not installed locally"; the node pulls it (`POST /v1/models/<id>`) and
  tries once more, as `VoiceSession.hear` does.
- **`language`** is auto-detected when empty. **`translate`** uses
  `/v1/audio/translations` and always answers in English.
- **`format`** — plain text, SRT, VTT or JSON with timings — fills `formatted`;
  `text` and `segments` are always there. `saveFile` stores it as a file.
- `STT_URL` in the worker; `stt` is in `HTTP_ALLOWED_HOSTS` (the deploy adds
  it). `concurrency: 1`, because Nova's ears share the container.
