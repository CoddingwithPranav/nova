# 38. Nova's voice leaves the browser

Status: superseded by 0040 (2026-09-26) — Nova speaks and hears only on the phone
Date: 2026-09-21

## Context

Nova could hear and speak, but only in one tab on one machine.
`apps/dashboard/src/components/nova/voice.ts` was `webkitSpeechRecognition` in
and `speechSynthesis` out. Both are browser APIs, and the consequences were not
small ones: Firefox could not listen at all, a plain Chromium build could not
reach Google's recognition service and so failed on the same machine where
Chrome worked, and Linux packagers routinely ship Chromium with no
speech-dispatcher support, so `getVoices()` returned nothing and Nova was
silent with no error anywhere. The file had grown a `noVoiceReason()` whose
whole job was explaining which of those had happened.

None of that is fixable from inside a browser. And the ambition made it worse:
a phone, a watch or a shell script cannot reuse one line of a `SpeechRecognition`
object. Whatever came next would have been a second implementation of listening,
which is how a bug survives in the one nobody runs.

## Decision

**The server hears and speaks. The browser captures a microphone and plays
PCM.** One WebSocket, `/nova/voice`, carries audio in and audio out; the
contract is `packages/shared/src/nova-voice.ts` so any client can implement it,
and authentication is the session cookie *or* an API key — the second is what
makes a non-browser client possible with no new work.

Turn events are `NovaEvent`, reused verbatim from the SSE route. A spoken turn
and a typed turn produce the same stream and the same renderer.

**WebSocket rather than WebRTC.** WebRTC's advantage is packet-loss resilience,
and it costs a TURN deployment, SDP negotiation and UDP — which the Cloudflare
tunnel in front of nova does not carry. A WebSocket rides the TLS path that
already carries the gateway's VNC bridge and needs no new nginx location. The
frame contract lives in `shared` rather than in the socket precisely so WebRTC
can become a second transport later without touching the surface.

**`voice.ts` is deleted, with no fallback.** Two implementations of listening
means the rarely-run one rots. Typing is unaffected when the socket is down,
and the surface says so rather than looking broken.

## What the measurements decided

Everything below was timed before it was built, on a `--cpus 2` container
standing in for nova — an Oracle Ampere A1 with 2 OCPU, which is the ceiling
rather than a setting since Oracle halved the Always Free allowance in June
2026. Full numbers in `docs/nova-voice.md`.

**Piper, not Kokoro.** Kokoro on two cores runs at RTF 1.2–1.5: it generates
speech *more slowly than the speech plays*, so a playback buffer drains faster
than it fills. That is a throughput wall, not a latency figure to tune, and no
amount of chunking gets under it. Piper on the same two cores runs at RTF 0.023.
Kokoro keeps the `tts.kokoro` node, where a render has minutes and quality is
what matters.

**Nova hears English and reads Hindi.** Whisper needs `large-v3-turbo` before
Hindi transcription is worth acting on — `base` rendered "रेंडर रोक दो" as
"länder rock door" and once answered in Urdu script — and turbo takes 8–10 s per
utterance on two cores, falling only to 5 s given eight times the cores because
it is decode-bound rather than core-bound. There is no CPU arrangement of it
that is a conversation. Piper *speaks* Hindi in 95 ms, so a typed Hindi question
is answered aloud in Hindi. The transcription request pins `language=en` rather
than auto-detecting: detection on a short command is what produced the Urdu.

**A sentence is the unit of streaming.** Both servers return a short reply as a
single chunk — measured, first byte and last byte together at every size. So
splitting the model's deltas into sentences and synthesising each one
separately is not an optimisation layered on a streaming TTS; it is what
*creates* the streaming. First audio, end to end against live containers: 21 ms.

**Silence is never empty.** Two seconds of digital silence through
`faster-whisper-base` comes back as the word "you", with `no_speech_prob` 0.735
against 0.013 for real speech. A list of known hallucinations would not have
caught it — nobody would think to add "you" — so the guard is the model's own
confidence. That shape was found in a captured response; the documented `json`
format carries no confidence at all, which is why the lab asks for
`verbose_json`.

## Consequences

- Two more containers, `stt` and `piper`, with the same posture as `kokoro`: on
  the compose network, never published, no credential, no vendor.
- Neither needs an `HTTP_ALLOWED_HOSTS` entry, and adding one would mislead.
  That list exempts private addresses for `ctx.http`, which is the *tools'*
  client; these are reached from the API process on URLs that come from
  configuration and never from a caller — the same exemption `auth-core` has.
- `speaches` does not download a model because `WHISPER__MODEL` names one; it
  404s until an explicit `POST /v1/models/<id>`. `tools:init` does that, or
  voice fails on a fresh deployment in a way that reads as a broken feature
  rather than a cold cache.
- A voice turn is the second execution in the lab that is not a Job, after the
  Antigravity chat stream. It holds a socket rather than a queue slot, and the
  scheduler's ledger cannot see it — the same caveat ADR 0037 records.
- `packages/voice` is pure and takes an injected `fetch`, so both adapters are
  tested against responses captured from the running containers rather than
  from documentation. That rule is in this repo because `tts.gemini` was written
  from the docs, had a fixture encoding the same fiction, and passed every test
  while never once reading a real reply.
