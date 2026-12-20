# Text to speech

Three nodes that turn a script into a voice, with one output shape between
them — `audio` (a file reference), `durationSeconds`, `characters`, `model`,
`voice` — so a template can swap one for the other without touching the node
after it.

| Node | Runs on | Cost | Languages |
|---|---|---|---|
| `tts.kokoro` | The lab's own `kokoro` compose service, CPU | None | English (US, UK), Hindi, Spanish, French, Italian, Japanese, Portuguese, Mandarin |
| `tts.gemini` | Google AI Studio, with a key | Free tier for the Flash TTS models; Pro TTS is paid | 100+, detected from the text |
| `tts.piper` | The lab's own `piper` container — CPU | None | The ten `NOVA_VOICES` (English) and Hindi |

## `tts.kokoro`

[Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) wraps the 82M
Kokoro model behind an OpenAI-shaped `POST /v1/audio/speech`. The image ships
the weights, runs on arm64, and speaks a thirty-second Hindi voiceover in a
few seconds on two Ampere cores. Nothing leaves the machine.

**Credential** `kokoro` — `baseUrl` (`http://localhost:8880` under `pnpm dev`,
`http://kokoro:8880` in the production stack) and an optional bearer token
the server does not need by default. **Test** reads the voice list.

**Inputs**

| Field | Notes |
|---|---|
| `text` | Up to 5,000 characters. |
| `voice` | `<lang><sex>_<name>`: `af_heart`, `hf_alpha`, `hm_omega`… The dropdown reads the server's list once the credential is chosen; `af_heart` when empty. |
| `language` | Overrides the language the voice implies. Leave it: Hindi text through an English voice's phonemiser is gibberish either way. |
| `speed` | 0.5–2, 1 is natural. |
| `format` | `mp3` for a small file, `wav` for an exact `durationSeconds`. |

**Traps**

- The server is a private hostname. `HTTP_ALLOWED_HOSTS` must carry it —
  `deploy.sh` appends `kokoro`; local `.env` has `localhost` from
  `tools:init` — or every run fails at connect time on the SSRF guard.
- `GET /v1/audio/voices` answered strings before 0.9 and `{ id, name, … }`
  objects from 0.9. `kokoroVoiceIds` in `packages/shared` reads both.
- Its refusals come as `{ detail: { error, message } }`, not `{ error }`.
- `resources: { concurrency: 1 }`: two syntheses on two cores are both slower
  than one after the other.
- `ENABLE_VOICE_TAGS` and `ENABLE_SSML` are off in the compose service — the
  text comes from a model upstream, and the server's own markup would be
  parsed out of it.

## `tts.gemini`

**Credential** `gemini` — an AI Studio key. A Google AI Pro subscription is
the consumer product and does not include one; the key is free at
[aistudio.google.com/apikey](https://aistudio.google.com/apikey).

**Inputs**

| Field | Notes |
|---|---|
| `model` | From the `gemini-tts-models` option set — speech models only. `gemini-3.1-flash-tts-preview` and `gemini-2.5-flash-preview-tts` are free; `gemini-2.5-pro-preview-tts` needs `allowPaid`. |
| `text` | Up to 5,000 characters. For two speakers, one line per turn as `Name: words`. |
| `style` | Plain words — "cheerfully, fast" — sent as `Say cheerfully, fast: …`, which is Google's whole API for tone. |
| `mode` | `single` (one `voice`) or `dialogue` (`speakerA`/`voiceA`, `speakerB`/`voiceB`). |
| `allowPaid` | Off, a paid or unverified model fails the node before any request. |

**Output is WAV, always.** Gemini returns raw 24 kHz 16-bit mono PCM as
base64 with no container; `pcmToWav` writes the 44-byte RIFF header. An MP3
is the FFmpeg node's `convert`, one step on.

**Two routes.** Google's documentation moved speech to the Interactions API
(`POST /v1beta/interactions`, `response_format: { type: "audio" }`,
`generation_config.speech_config`) in 2026; the 2.5 previews launched on
`POST /v1beta/models/{model}:generateContent` with
`responseModalities: ["AUDIO"]` and `speechConfig.voiceConfig.prebuiltVoiceConfig`.
The node tries the documented route first and moves to the other only on a
refusal that names the route (a 404, or a 400 about an unknown field), never
on one about the key or the text. The route that answered is in the job's
metadata as `route`. Both bodies and both answer shapes are in
`gemini-request.ts`, tested.

**Traps**

- A chat model given a speech request answers with words. The node reports
  "answered without audio" and says to pick a speech model.
- The free tier is per project and per day; a 429 carries Google's wait and
  the node relays it as `retryAfterMs`.
- A model the pricing page has not been read for is `unknown` and refused
  — the seed in `packages/ai-providers/src/gemini.ts` is dated, and adding a
  model means reading the page, not guessing.

## In a template

The narrated Shorts (`hindi-facts-short`, `curiosity-short`,
`hindi-story-short`) bind `idea.script` into `tts.kokoro`, mix the voice over
an instrumental bed (`ffmpeg mixAudio`, `mixDuration: first`, volumes
`1, 0.18`), fit the film to the narration (`fitToAudio`), and burn the script
in as captions (`addSubtitles` with the `captions` text field). Replace the
voice node with `tts.gemini` and bind the same script; nothing after it changes.

## `tts.piper`

The container Nova speaks through, as a node. ~RTF 0.02 on two cores against
Kokoro's 1.2–1.5, so a long script takes seconds — less expressive than Kokoro
or Gemini, and the right choice for a notification, a draft or a long read-out.

- **No credential.** `PIPER_URL` in the worker (`http://piper:5000` in compose,
  `http://localhost:8891` under `pnpm dev`). Its host is private, so `piper` is
  in `HTTP_ALLOWED_HOSTS`; `deploy.sh` adds it.
- **Voices** are the ones baked into the image — `NOVA_VOICES` plus
  `hi_IN-pratham-medium` — as fixed options, so a choice never waits on a
  download and the dropdown cannot offer a voice the server lacks. A custom id
  is accepted for a voice added to the image later.
- `speed` is sent as Piper's `length_scale`, its reciprocal.
- WAV out, `concurrency: 1` — Nova's live voice shares the server.

The pure Gemini request builders now live in `@homelab/ai-providers`
(`gemini-tts.ts`) and the voice list in `@homelab/shared`
(`GEMINI_TTS_VOICES`); `tools/tts/src/gemini-request.ts` re-exports them. (Nova's
cloud voice once shared them; it was removed by ADR 0040.)
