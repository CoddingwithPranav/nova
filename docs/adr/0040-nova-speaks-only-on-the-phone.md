# 40. Nova speaks and hears only on the phone

Status: accepted
Date: 2026-09-26
Supersedes: 0038, and the cloud voice and cloud hearing (`docs/nova-voice.md`)

## Context

Nova's voice had become four paths:
- the browser's microphone and the lab's Whisper;
- the lab's Piper;
- Gemini TTS in the cloud;
- Groq Whisper in the cloud.

The phone reached all four through a socket carrying PCM both ways.

On 2026-09-26 Gemini's free tier refused the tenth preview of the day ("limit:
10 requests per day"), and the operator asked for no cloud in Nova's voice at
all.

The same day the phone gained sherpa-onnx (`modules/audio-route`). With it:
- Kokoro or Piper speak on the device;
- a streaming zipformer hears on the device, decoding 6.5 s of speech in 0.12 s
  on a laptop;
- no audio is uploaded and nothing waits on a server round trip per sentence.

Keeping the lab's voice beside it would have meant two ways to hear and two to
speak, each with its own failures and fallbacks.

## Decision

- **The phone is Nova's only voice and ears.** Settings → Voice downloads the
  synthesiser (Piper or Kokoro, pinned by SHA-256) and the recogniser. Until
  both are present, Talk says so and opens Settings; there is no fallback voice.
- **The voice socket carries text only.** The phone sends `heard {text}`. The
  server sends each sentence as `say {text, language}`, cleaned by `speakable`
  and tagged by script. The turn's own `NovaEvent`s go down the same socket.
  - `VoiceSession` keeps what belongs to the conversation: the shutdown phrase,
    standby, the wake word, "Yes?", and speaking follow-ups.
- **The web is text-only.** The dashboard's microphone, audio worklets, voice
  picker and Settings → Voice are removed. The orb, the brain and the gestures
  stay. *Superseded 2026-10-31 by ADR 0043: the browser now speaks and hears
  for itself, the same way the phone does — still no server voice.*
- **No cloud voice, no cloud hearing.** `CloudVoiceService`,
  `CloudHearingService`, the preview and status routes, and the `engine`,
  `cloud`, `hearing`, `voices` and `speed` voice settings are gone.
  - The lab setting keeps `speak`, `wakeWord` and `language`, which the server
    still reads.
  - Stored rows with the old fields parse cleanly; the fields are dropped.
- **The workflow nodes are untouched.** `tts.gemini`, `tts.piper`, `tts.kokoro`,
  `stt.local` and `stt.transcribe` still run, and the `piper`/`stt` containers
  stay for the last two. The Gemini and Groq credentials stay in the vault.

## Consequences

- No quota, no daily limit and no vendor stand between the operator and Nova's
  voice. The phone's own speed decides the engine: Settings measures it.
  - Kokoro is too slow on a Redmi Note 7 Pro (Snapdragon 675); Piper is instant
    on it.
- **Hindi is not heard.** No streaming model that runs on a phone hears Hindi
  well. Nova still *speaks* Hindi, per sentence, in Kokoro's or Piper's Hindi
  voice.
- A phone with a release of the app from before this ADR sends audio and a
  hello the server no longer accepts. It must be updated.
- `@homelab/voice` is now only the sentence splitter.
