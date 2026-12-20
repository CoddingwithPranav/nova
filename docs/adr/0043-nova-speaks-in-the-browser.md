# ADR 0043 — Nova speaks and hears in the browser, too

Date: 2026-10-31 · Status: accepted · Amends ADR 0040

## Context

ADR 0040 moved Nova's voice onto the phone and made the web text-only, because
the alternative was the lab's server (or a cloud) doing speech. The operator
asked for the same on the dashboard, without the server: "use the browser
storage to download the text to speech and speech to text model … so that I
don't have to run it on server". Most laptops have integrated graphics, where
WebGPU is missing or unreliable, so it has to run on the CPU.

## Decision

The dashboard runs sherpa-onnx's WebAssembly build in workers, with models
from Hugging Face kept in Cache Storage. The lab sees only the words, as a
typed turn. Details in `docs/nova-voice.md`, In the browser.

- **CPU only, measured per machine.** A first guess from cores and memory,
  then a timed sentence decides between Supertonic and Piper, and the step
  count (`adjustPlan`).
- **Streaming zipformer, not Moonshine.** sherpa-onnx ships Moonshine to the
  browser only in a threaded build that needs cross-origin isolation; isolating
  the dashboard would break its iframes (previews, noVNC).
- **The typed path, not the voice socket.** What is heard is `nova.ask`; the
  reply is spoken from the live turn. Every card and the transcript work
  unchanged; the socket stays the phone's.

## Consequences

- No server container, no proxy: a browser that can reach Hugging Face can
  speak. One that cannot (offline, blocked) shows the download error.
- ~140–220 MB per browser for a usual set (hearing + one voice).
- Hindi is spoken, not heard — the same limit as the phone.
