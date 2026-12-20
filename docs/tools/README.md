# The tools

One page per domain. Each covers every tool in it: purpose, inputs, outputs,
credentials, an example, limitations, rate limits and security notes.

| Page | Tools |
|---|---|
| [AI](ai.md) | `ai.groq` · `ai.gemini` · `ai.cloudflare` |
| [Audio](audio.md) | `stt.transcribe` · `stt.local` |
| [Text to speech](tts.md) | `tts.kokoro` · `tts.gemini` · `tts.piper` |
| [Images (local)](imaging.md) | `image.remove-background` · `image.vectorize` · `image.cutout-vector` · `image.ocr` · `image.generate` |
| [AI gateway](gateway.md) | `apiwrapper.health` · `idea.generate` · `apiwrapper.flow.text-to-video` · `apiwrapper.flow.image-to-video` · `apiwrapper.qwen.text-to-video` · `apiwrapper.qwen.image-to-video` · `apiwrapper.gemini.text-to-video` · `apiwrapper.gemini.image-to-video` · `apiwrapper.image` · `apiwrapper.character` · `apiwrapper.music` · `apiwrapper.research` |
| [Antigravity](antigravity.md) | `antigravity.chat` · `antigravity.quota` · `video.scene` |
| [Kaggle generation](kaggle.md) | `kaggle.image` · `kaggle.video` · `kaggle.audio` · `kaggle.music` |
| [Media](media.md) | `ffmpeg` · `thumbnail.build` · `pexels` · `unsplash` |
| [Publishing](publishing.md) | `youtube.publish` · `youtube.analytics` · `youtube.stats` · `instagram.publish` · `instagram.stats` · `facebook.publish` · `facebook.post` · `facebook.stats` · `tiktok.publish` · `tiktok.stats` |
| [Approvals](../approvals.md) | `approval.request` — four decisions, routing, Discord |
| [Research](research.md) | `web.reader` · `rss.read` · `url.metadata` · `youtube.research` · `search.web` · `trends.research` · `ideas.research` · `music.trending` |
| [Series](series.md) | `series.collect` — the published parts of an arc, for the compilation |
| [Insights](insights.md) | `insights.learn` — the channel's own results as lessons for the next episode |
| [Weather](weather.md) | `weather.current` |
| [Places, location and time](location.md) | `location.current`, `time.current`, Settings → Places |
| [Visual](visual.md) | `visual.html`, a sandboxed HTML visual that Antigravity designs for any data |

The nodes that shipped before this — Echo, Logger, Time, HTTP Request, Web
Search, AI Summarize, the triggers, Email, Screenshot and PDF — are described in
[nodes.md](../nodes.md).

## What every tool here has in common

- **One definition.** The run form, the palette entry, the config panel, the
  binding picker and the worker's validation all come from the same
  `ToolDefinition` ([ADR 0008](../adr/0008-node-generation-is-derived-not-registered.md)).
- **Files are references, never bytes.** A tool that produces a file writes it
  with `ctx.saveArtifact` and returns an id. Nothing large travels through a
  workflow's JSON ([storage.md](../storage.md)).
- **Every outbound request goes through `ctx.http`**, so SSRF policy, size caps,
  redirect limits and cancellation apply once, to all of them
  ([http-safety.md](../http-safety.md)).
- **Secrets are vault rows chosen at design time**, opened at execute time, and
  scrubbed from every log line ([credentials.md](../credentials.md)).
- **Failures are classified.** Transient failures are retried through admission;
  permanent ones are not, and carry a remediation
  ([tool-contract.md](../tool-contract.md)).
