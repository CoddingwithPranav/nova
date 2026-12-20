# Nova's voice

Nova speaks and hears **on the device in front of the operator** — the phone
(ADR 0040, 2026-09-26) and, since 2026-10-31, the dashboard's own browser
tab (below; ADR 0043). No cloud and no lab container is involved: the device
runs the synthesiser and the recogniser itself, and only words reach the lab.

## On the phone

`apps/mobile/modules/audio-route` (Kotlin) owns the microphone, the speaker
and sherpa-onnx 1.13.8:

- **Speaking:** Piper int8 (the lab's own ten voices plus three Hindi, about
  21 MB each) or Kokoro int8 multi-lang v1.0 (132 MB, English and Hindi voices
  in one file). Chosen per phone in Settings → Voice.
- **Hearing:** the streaming zipformer
  `sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06` (57 MB, English). Its
  endpoint rules end an utterance after a quiet stretch the operator picks on
  the phone — **Pause before she answers**, 0.8–3 s, default 1.2 s. It was a
  fixed 0.6 s and a breath mid-sentence is longer, so she answered half a
  thought. Changing it rebuilds the recogniser (the rules are fixed when it is
  made); **Speaking speed** (0.85–1.5×) applies from the next sentence. Both
  are per phone, in `deviceVoiceStore`.
- **Models** download from sherpa-onnx's GitHub releases, pinned by SHA-256
  (`apps/mobile/src/lib/voice/models.ts`). Until the chosen synthesiser and the
  recogniser are both on the phone, Talk says so and opens Settings.

Measured with sherpa-onnx on a laptop at 2 threads:

| | Real-time factor | First audio |
|---|---|---|
| Kokoro | 0.70 | only once a whole sentence is made |
| Piper | 0.12 | about 0.5 s |
| Recogniser | — | 6.5 s of speech decoded in 0.12 s |

A phone measures itself with **Test speed**, and above 0.9 it recommends Piper.
On a Redmi Note 7 Pro, Kokoro's first preview took 16 s with the model load.
Kokoro speaks a long first sentence's opening clause on its own
(`splitOpening`) so her first words come sooner.

## The protocol

One WebSocket, `/nova/voice`, authenticated like the REST routes (the phone's
bearer session or an API key). Its contract is `packages/shared/src/nova-voice.ts`.
Every frame is JSON text:

- **Phone → lab:**
  - `hello {conversationId, position?}` first;
  - `heard {text}`, which is what it transcribed;
  - `text {content}` for a typed turn;
  - `confirm`, `choose`, `fields`, `save` to answer cards;
  - `stop`, `ping`.
- **Lab → phone:**
  - `ready`;
  - `transcript` (the echo of `heard`);
  - `say {text, language}`: one sentence, cleaned by `speakable`, its language
    from its script (`speechLanguageOf`);
  - every `NovaEvent` of the turn;
  - `standby {on, ignored?}`, `shutdown`, `pong`.

`VoiceSession` (`apps/api/src/nova/voice-session.ts`) is what is left on the
server:
- runs the turn with `spoken: true`;
- cuts the reply into sentences as it streams (`SentenceStream`);
- follows "Nova, shut down";
- handles standby and the wake word (after 20 s of quiet she acts only on what
  starts with her name; her name alone gets "Yes?");
- speaks follow-up reports.

The phone mutes its recogniser from the question until `done`, plus a 700 ms
echo tail. A Stop flushes the phone's speaker and sends `stop`.

## In the browser

The Ask pill has a microphone, and the Session card (the sliders in the pill)
has a **Voice** line that opens Settings → Voice. Everything runs in the tab,
on the CPU, through sherpa-onnx's WebAssembly build:

- **Runtime.** `apps/dashboard/scripts/fetch-sherpa-web.mjs` (run before `dev`
  and `build`) takes the engines out of sherpa-onnx's demo bundles into
  `public/sherpa/` (not committed): the speech binary (2.0.1 — Supertonic and
  Piper), Piper's espeak-ng phonemizer, and the *streaming* recogniser (1.13.7).
  Not the VAD + offline build that runs Moonshine: it is threaded, its memory is
  a SharedArrayBuffer, and it will not start in a page that is not cross-origin
  isolated, which the dashboard is not. The demos' baked-in models are left
  behind (`getPreloadedPackage` hands the loader an empty package).
- **Workers.** `public/voice/tts-worker.js`, `phonemize-worker.js` (sherpa-onnx
  2.0 took espeak out of the engine, so Piper is handed phonemes) and
  `asr-worker.js`; `capture-worklet.js` taps the microphone.
- **Models** come from Hugging Face — the one mirror that answers a browser;
  GitHub's release downloads send no CORS header — pinned by commit and
  SHA-256 in `packages/shared/src/web-voice.ts`, verified before they are kept
  in Cache Storage (`src/lib/voice/model-store.ts`). Nothing over a few hundred
  MB: the WASM heap is capped at 2 GB, so parakeet and Bark Clean do not fit.
- **Hearing:** streaming zipformer Kroko (71 MB, the phone's own), or the 20M
  model on a machine that cannot keep up. Words show under the pill as they are
  heard; the endpoint rules are the phone's.
- **Speaking:** Piper (the server's ten English voices, three Hindi; ~63 MB
  each, Hindi fetched the first time a reply needs it) or Supertonic 3 (145 MB,
  English and Hindi in one). Measured in Chromium on a 16-core laptop,
  single-threaded: Piper made speech at ~0.2× real time, Supertonic at 0.74× at
  4 steps — so Piper is the voice for any laptop and Supertonic is an upgrade a
  fast machine earns.
- **Best for this PC** (`planWebVoice`, `adjustPlan`): a guess from cores and
  memory decides what to download first, then one sentence is timed through
  the voice and back through the ears, and the plan is held to that — fewer
  Supertonic steps, or Piper, or the 20M ears. Kept per browser; *Measure
  again* forgets it. **Manual** uses exactly what is picked.
- **The loop** is the typed path: what is heard goes in as `nova.ask`, so cards,
  the transcript and Activity behave as for typing, and the reply is spoken a
  sentence at a time from the live turn (`SentenceStream`, `speakable`).
  Half-duplex, as on the phone: the microphone is ignored while she thinks or
  speaks. "Nova, shut down" or the mic button ends it.
- **Traps found building it:** an AudioContext made after the download has
  outlived the click and starts suspended (both are made in the click); a
  worklet node nothing pulls is never processed (it feeds a muted gain); a
  transferred block's length reads 0 (the worklet holds its size as a number);
  espeak-ng here has `en` (British), `en-us` and `hi` — `en-gb` fails.

## Settings

The `voice` lab setting keeps only what the server reads:
- `speak`: say replies at all;
- `wakeWord`;
- `language`: English, what the phone hears.

Both switches are on the phone's Settings → Voice. Which voice speaks is a
per-phone choice (`deviceVoiceStore`), not a lab setting.

## Not Nova's voice

The `piper` and `stt` containers stay for the `tts.piper` and `stt.local`
workflow nodes. `tts.gemini`, `tts.kokoro` and `stt.transcribe` are nodes too,
and untouched.
