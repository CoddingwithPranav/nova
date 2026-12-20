# AI gateway nodes

Eleven nodes that generate media and answer questions through **personal web
accounts** — Google Flow (Veo), Qwen, Gemini and ChatGPT — none of which has a
public API. They all call the **gateway** (`gateway/`, the `gateway` container
on the server; ADR 0033). Their ids still begin `apiwrapper.` — the name the
gateway had when they were written — because those ids live in every saved
graph and job row and are never shown to an operator.

| Node | Id | Provider | Produces |
| --- | --- | --- | --- |
| AI Gateway Check | `apiwrapper.health` | the gateway | which providers are usable right now; fails a run up front |
| Content Idea | `idea.generate` | Gemini | one idea — a video, a song, or a story in scenes — as separate bindable fields |
| Flow Text to Video | `apiwrapper.flow.text-to-video` | Flow (Veo) | MP4 |
| Flow Image to Video | `apiwrapper.flow.image-to-video` | Flow (Veo) | MP4 |
| Qwen Text to Video | `apiwrapper.qwen.text-to-video` | Qwen (Wan) | MP4 |
| Qwen Image to Video | `apiwrapper.qwen.image-to-video` | Qwen (Wan) | MP4 |
| Gemini Text to Video | `apiwrapper.gemini.text-to-video` | Gemini (Veo) | MP4 |
| Gemini Image to Video | `apiwrapper.gemini.image-to-video` | Gemini (Veo) | MP4 |
| Text to Image | `apiwrapper.image` | Gemini, Flow, ChatGPT **or** Qwen | PNG; Gemini and ChatGPT also take a source image to edit |
| Text to Music | `apiwrapper.music` | Gemini | MP3 |
| Deep Research | `apiwrapper.research` | Gemini | a markdown report + sources |

> **There are no chat nodes here any more** (2026-09-18). `apiwrapper.chat.chatgpt`,
> `.qwen`, `.gemini` and `.google-ai-mode` were deleted: text generation lives
> on `antigravity.chat`, which is plain HTTPS rather than a driven browser and
> so does not break when a provider redesigns its web app. Google AI Mode
> itself left the gateway on 2026-09-19 — it needed the operator's own Chrome
> and an extension, which a container cannot hold. What stays on this gateway
> is everything Antigravity cannot do — image, video, music, Flow — and
> Gemini's real Deep Research.

## The contract is asserted, not remembered

The gateway is a separate repository on a separate machine, and it has been
rebuilt underneath this lab more than once. When it was, nothing failed loudly:
FastAPI discards a field it does not recognise, so the Flow node went on sending
a `download_quality` that had stopped existing and every clip came back at the
project's own sticky settings while the node reported success.

Three layers hold the contract now, and each catches what the one above cannot:

1. **The document.** A copy of the gateway's OpenAPI document lives at
   `packages/apiwrapper-providers/gateway/openapi.json`, and `contract.test.ts`
   asserts every route, field and enum these nodes rely on against it.
   Refresh it with `pnpm --filter @homelab/gateway-providers gateway:contract`
   after the gateway changes; the tests that fail afterwards are the list of
   what to fix.
2. **The recording.** `pnpm --filter @homelab/gateway-providers gateway:record`
   calls every route the nodes use against the *running* gateway with plain
   `fetch` — no Postgres, no worker — and writes what came back to
   `fixtures/<wrapper>/<route>.json`, sanitised (no key, no e-mail, no home
   path). `fixtures.test.ts` replays them: every 2xx body must carry every
   property its response schema declares, and every error must classify the
   way the gateway's own guide says. A field the gateway quietly stopped
   sending fails there, not in a run that reports success with an empty
   output. It spends real quota — one call per media route — and says so.
   `--only flow,gemini` and `--skip video,music` narrow it.
3. **The worker.** `pnpm verify:gateway` writes one Job per gateway node and
   lets the real scheduler admit it — the node code, the vault, the pool lane,
   the poll loop and the artifact write, which is what actually matters — and
   prints a table. It needs the worker running.

**The guide is the contract.** The gateway ships `docs/integration.md`, and
the client (`packages/apiwrapper-providers`) is written to it section by
section: §A4's job pattern, §A5's timeouts, §A6's concurrency table (which is
where the pool lanes come from), §A7's error codes and retry policy, §A8's
health reads, §A9's file rules. Read it before changing any gateway node.

## What each provider can actually do

Nothing here is a design preference — it is what the gateway's routes accept.

| | Image | Image + prompt → image | Video | Image → video | Music | Deep research | Transport | Session |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Flow | ✓ (composer settings) | — | ✓ Veo, queued | ✓ | — | — | Playwright Firefox, runtime profile per account | Google cookies from the source profile |
| Gemini | ✓ | ✓ | ✓ Veo | ✓ | ✓ | ✓ real, async | `gemini-webapi`, no browser | Google cookies from the source profile |
| ChatGPT | ✓ | ✓ | — | — | — | — | Playwright Firefox, runtime profile per account | chatgpt.com cookies from the source profile |
| Qwen | ✓ | — | ✓ Wan | ✓ | — | — | Playwright Firefox, one profile | cookies **and** a localStorage token |

**Flow publishes no model list.** `GET /flow/v1/models` does not exist; the
roster is a dropdown inside Flow's own composer. The `model` field is free
text, matched on a display-name prefix. What the gateway *does* publish is
`GET /flow/v1/options` — the composer's toggle groups and, more usefully, which
value each is currently set to, because the panel is sticky per project and
that is what an unset field means.

### Verified against a live gateway, 2026-09-11

Recorded (`gateway:record`, 105 calls in six minutes, gateway commit `0470cdb`)
and then run through the worker (`verify:gateway`, 25 nodes). Both tables are
from the same day, against three Gemini accounts, three ChatGPT accounts, two
Flow accounts (1,728 credits between them), one Qwen session and the AI Mode
extension.

| Route | Result |
| --- | --- |
| `POST /<p>/v1/chat/completions` with a stored conversation | Gemini and ChatGPT both remembered the first turn ("Your name is Asha", "Teal") |
| `POST /gemini/v1/video` → poll | **completed** in 102 s — this account is eligible now (it was not on 2026-09-10) |
| `POST /flow/v1/video` → poll | completed in ~70 s, a 752 KB MP4 |
| `POST /qwen/v1/video` → poll | completed in ~2.5 min; Qwen is signed in |
| `POST /gemini/v1/research` (`timeout: 300`) | **completed** in ~4 min, a real report with sources |
| `POST /gemini/v1/music` | **422** on two of three accounts — "did not invoke its music generation tool … try again" — and a track on the third |
| `POST /gemini/v1/image`, `/flow/v1/images/generations`, `/chatgpt/…`, `/qwen/…` | one image each, 25–55 s |
| `GET /flow/v1/options` | 13 s warm (past three minutes cold) |
| `GET /qwen/v1/accounts` | **404** — Qwen has no roster; only Gemini, ChatGPT and Flow do |
| bad key, unknown job, bad model, gone conversation | `401 invalid_api_key`, `404`, `404 model_not_found`, `404 conversation_not_found` |

Then through the worker:

| Node | First pass | After the fixes below |
| --- | --- | --- |
| `apiwrapper.health`, all four chat nodes, both AI Mode routes, both research providers, all four image providers, Gemini and Qwen video (text and image), the conversation follow-up | completed | — |
| `apiwrapper.music` | **failed** — a Gemini account without the music tool, refused as a prompt problem | completed, walking the roster |
| `idea.generate` (song) | **failed** — Gemini's own "something went wrong" on both attempts | completed, walking the roster |
| `apiwrapper.flow.text-to-video`, `.image-to-video` | **failed** — "Flow produced image rather than video", same prompt that made a clip an hour earlier | completed, with the video hint on the wire and one retry |
| `ffmpeg fitToAudio` (a 4 s clip under a 74 s track) | — | completed: a 73.9 s video |
| Qwen chat | completed on attempt 2 — the first was `busy` | — |

Four things this settled that reading could not:

**Whether a Google account can make music is per account, and the gateway
rotates.** One of three produced a track; the other two answered "Something
went wrong while trying to generate the music. Please try again" — once as a
`422`, once as a `200` with an apology and no asset. Left to the rotation a
node lands on a failing account a third of the time. So the music, image and
idea nodes walk the roster themselves (`withAccountFallback`): the first call
is the gateway's choice, and each "try again" pins the next account not yet
tried. A refusal on every account is permanent; a "try again" on every account
is transient and retried once more later.

**Flow's default model picks the media type from the wording.** The same plain
scene description on the same account made an MP4 at 03:48 and a JPEG at
04:20, and the gateway's message was exact: "its agent picks the model from the
wording — say what you want explicitly". So unless a Veo model is named the
video nodes prepend `Generate a video clip, not a still image:` (or `Animate
this image into a video:`) on the wire, the image node prepends its still-image
hint, and that one failure — a still for a video prompt, or the reverse — is
transient so the second submission goes out with the hint. Every other job
failure stays permanent: a retry would spend credits on the same answer.

**Flow's composer settings are per account, and a composer read can fail.**
One account's composer did not offer `10 s`; with a Veo model named, none
offers `duration` or `resolution` at all (sending one fails the job before
anything is spent); and the account that had just rendered with `Veo 3.1 -
Fast` answered "composer does not offer model=Veo 3.1 - Fast" twenty minutes
later. The dropdown is read from a live page, so that last one is transient
and free, and the video nodes retry it. The content templates name
`Veo 3.1 - Fast` and send no duration or resolution — the third concurrent
run of all three reached its reviews with 2:58, 3:01 and 0:32 of finished
video, matching the first.

**Gemini's web app sometimes pastes a second reply into the first.** The story
idea came back as one JSON object whose `script` string was cut off by a second,
complete object — `…turning{\n  "title": …`. The parser used to take the first
brace and fail; it now tries every place an object starts and keeps the one
with the most fields.

**A lease is what keeps a benched account out.** A credential at `poolSlots: 0`
pointing at a down Cloudflare tunnel was handed three Flow renders when the
lane defaults were first added — every one a `530`. `laneSlotsFor` now keeps a
zero-slot credential out of every lane unless a lane is opened by hand.

## The gateway is a separate server, and that is the whole design

None of these providers is reachable over HTTP with a key. Reaching them means
driving a signed-in browser: Playwright against a Firefox profile for Flow,
ChatGPT and Qwen, and Gemini's own web session for Gemini. That is a large,
fragile, machine-specific job, and it belongs to one place — the
**gateway**, vendored at `gateway/` and run as the `gateway`
container beside the API (ADR 0033), exposing one FastAPI document. Separate
process, separate language, one seam.

**None of that logic is reimplemented here and none of it should be.** The lab's
side of the seam is HTTP through `ctx.http`, and nothing else:

```
Flow / Qwen Text to Video node
      │  ctx.http, x-api-key
      ▼
gateway container (http://gateway:8000)     POST /flow/v1/video      → 202 {id}
      │  Playwright, Firefox profile, Flow  GET  /flow/v1/video/{id} → completed
      ▼
Flow / Gemini / Qwen / ChatGPT
      │
      ▼
gateway's output directory                  GET /flow/files/<name>
      │  streamed, socket → bucket
      ▼
MinIO                                       artifacts/<jobId>/<artifactId>/clip.mp4
      │
      ▼
file reference in the node's output
```

The gateway's file URL is never what a node returns. It is an address in a
directory on a machine this lab does not own, it disappears when that directory
is cleaned, and it is generally not reachable from wherever the dashboard is
running. The bytes are pulled into MinIO and what travels downstream is an
artifact id.

## Setup

On a deployed lab there is nothing to set up: `deploy.sh` mints `GATEWAY_URL`
and `GATEWAY_API_KEY`, adds `gateway` to `HTTP_ALLOWED_HOSTS`, and the API
seeds the credential on its next start. What remains is getting **sessions**
into it, which is **Settings → Gateway**:

1. **Import sessions from this computer** — *Make a link*, then run the one
   line it shows on the machine whose Firefox is signed in to
   `flow.google.com` / `gemini.google.com`, `chatgpt.com` or `chat.qwen.ai`.
   The script it downloads is `apps/api/src/gateway/exporter.py`: standard
   library only, snapshots each profile's cookie jar through SQLite's backup
   API (safe while Firefox runs), keeps only the provider hosts' cookies, drops
   `cf_clearance`, adds Qwen's localStorage token, uploads under the
   fifteen-minute single-use token. The command prints the gateway's verdict
   per profile. A new account restarts the gateway; a known one is live at once.
2. **Sign in** on an account's row when a provider wants a person. The
   gateway's own Firefox opens on the *source* profile in your tab (noVNC);
   log in, press **Finish**. Flow and Gemini read the source before their
   next operation, so no restart. **Fix challenge** opens the provider's
   *runtime* profile instead — where a Cloudflare clearance lives, bound to
   the browser and IP that earned it.

On a laptop, either `pnpm gateway:up` (the same container, published on
`127.0.0.1:8000`) or the desktop gateway (`cd gateway && ./run.sh`, signed
in in the desktop's own Firefox). Set `GATEWAY_URL="http://127.0.0.1:8000"`
and `GATEWAY_API_KEY` in `.env` to have the credential seeded, or add it by
hand under Settings → Integrations, and put `127.0.0.1` in
`HTTP_ALLOWED_HOSTS` — a loopback gateway is a private address and the SSRF
guard refuses it otherwise, which is the single most likely reason a first
run fails. A gateway on a public host needs no entry.

### Why the credential is pooled, and why the pool has lanes

`resources: { pool: 'api-wrapper', lane: '<provider>' }`, not `concurrency: 1`.
A gateway holds one browser session per provider, so two generations on the
*same* provider collide in it — but a Flow render and a Gemini track have
nothing in common and run side by side. The gateway's own table
(`docs/integration.md` §A6) says how much each provider takes at once: Gemini
two per signed-in account, ChatGPT one per account, Qwen one, Flow paced per
browser profile (one — its rate limit benches a profile for 45 minutes).

So the credential carries a slot count **per lane** (`poolLanes`), and the
scheduler counts `api-wrapper:flow` as its own pool
([ADR 0021](../adr/0021-a-pool-has-lanes.md)). The nodes with a `provider`
dropdown — image, research — pick their lane from it (`laneFor`). Press
**Test** on the credential: it reads `/health` and each provider's
`/v1/accounts` and offers slots from the real roster; a provider whose roster
could not be read is left alone rather than set to 0. A credential at
`poolSlots: 0` is out of every lane.

Leave the node's **AI gateway** field empty and the scheduler assigns one.

## Inputs and outputs

Every node outputs the standard file reference, so a downstream node binds
straight to it:

```json
{
  "success": true,
  "video": { "type": "file", "artifactId": "…", "filename": "abc.mp4",
             "mimeType": "video/mp4", "size": 4210233, "previewable": true },
  "artifactId": "…",
  "provider": "flow",
  "prompt": "a paper boat drifting down a rain gutter",
  "gatewayJobId": "gw-7"
}
```

### Character Sheet (`apiwrapper.character`)

The cast of a running series, drawn once and remembered (`docs/adr/0035`).

Give it a name, the series name and the cast text — every character and the
art style, described as a picture. The first run asks Gemini's image route for
a model sheet (each character front and three-quarter, three expressions,
neutral ground, no scene, no text) and records `{artifactId, cast, version,
sourceArtifactId}` in `ctx.memory` under `character:<series>`.

**Or build it from a picture you already have.** Pick one in **Source image**
— the asset library opens on the pictures the lab holds, each with a preview,
and takes an upload. The sheet is then built *from* that picture and the
instruction leads with *keep this character exactly*: the same face,
proportions, colours and markings, turned into the views and expressions. The
cast text still goes in, as what the character is; it is what tells the model
which parts matter. A different picture is a different character, so changing
it draws a new version exactly as changing the cast text does.

The **name** is what the sheet file is called on the Files page
(`pip-sheet-v1.jpg`) and what the node's log lines say. The series name is
used when it is empty. Every later run returns the **same
file with no generation**, unless the cast text changed, *Redraw the sheet* is
ticked, or the file is gone from storage — each of which draws the next
version.

Outputs `sheet` (bind it into an image node's source picture), `artifactId`,
`cast` (bind it into the idea node's Cast, so the text that was drawn and the
text the story is written against cannot diverge), `version` and `reused`.

The sheet is stored with `metadata.kept`, because nothing downstream of it
reaches a review and the intermediate sweeper would otherwise delete it ten
minutes after the first episode completed.

Use it as the *opening frame's* reference, not every frame's:

```
character ─→ frame0 (apiwrapper.image, provider gemini, image ← sheet, prompt ← scenes.0.frame)
                └─→ scene1 (flow.image-to-video) ─→ ffmpeg lastFrame ─→ scene2 ─→ …
```

Re-editing every scene from the sheet would break the continuous cut the
last-frame chain gives, and Gemini's route takes one image — a scene cannot
have both the sheet and the frame before it.

### Flow / Qwen Text to Video / Image to Video

Four separate nodes, not two nodes with a provider dropdown — the same
reasoning the chat nodes and the Gemini video pair already follow. Flow and
Qwen answer the same question with a different set of controls, so splitting
them means every field a node shows is one that provider's route actually
takes, and each node's `node.brand` is fixed rather than resolved from a
`provider` field at run time — the automation canvas shows the right vendor's
mark the moment the node is dropped, not once a dropdown is filled in.

| Field | Flow Text/Image to Video | Qwen Text/Image to Video |
| --- | --- | --- |
| `prompt` | ✓ | ✓ |
| `image` (Image to Video only) | ✓ | ✓ |
| `model` | ✓ — combobox: two known names, or any typed prefix | — |
| `duration` (4/6/8/10 s) | ✓ | — |
| `resolution` (360p/720p) | ✓ | — |
| `aspectRatio` (16:9/9:16) | ✓ | — |
| `outputCount` (x1–x4) | ✓ — **always sent, as 1** | — |
| `mode` (agent/direct) | ✓ — **always sent, as `direct`** | — |

Qwen's nodes have no Flow fields to hide: Wan's shape is fixed and Qwen's route
takes a prompt and an image — those are literally the only two properties on
its request schema, so a duration control that does nothing is not offered at
all rather than shown and disabled.

`duration` applies to Flow Image to Video too. An earlier version of this node
assumed Flow drops the control once a reference image is attached and left it
out — wrong: a live read of the account's own composer (`GET
/flow/v1/options`) with `video.source` set to `"Ingredients"` (the
image-attached mode) still listed `duration` as a real, selectable control.
Both Flow video nodes now share the identical field set.

**Two fields go on the wire whether or not you touch them**, and both are
deliberate departures from "leave the composer alone":

- **`output_count` is sent as 1.** Flow's `x1`–`x4` decides how many takes one
  submission produces, and each take is a separate charge against the account's
  credits. The panel is sticky per project, so an untouched project left on `x2`
  turns every request into two generations. There is no reading of "unset" that
  makes silently doubling the bill the safer default.
- **`mode` is sent as `direct`.** Agent mode hands the prompt to Flow's creation
  agent, which decides for itself what to build and then waits for an approval
  click nothing here can give — so a run left on it hangs until the node's own
  timeout. It also collapses the settings panel, so the fields above stop
  applying.

Neither is a `.default()` on the field, because a Zod default is applied whether
or not the operator chose it and would make a chosen value indistinguishable
from an untouched one. They are defaulted in `flowBody`, where the reason is
written down. Every other field carries no default at all: unset means "leave
Flow's composer as it is", and `GET /flow/v1/options` is what reports the state
it is being left in.

**`model` is a combobox, not a real dropdown.** `GET /flow/v1/models` does not
exist — Flow's roster is a dropdown inside its own composer with no API this
lab can read — so there is no way to offer every value an account might have.
It lists the two names this repo has actually verified work (`Veo 3.1 -
Quality`, `Omni 1.1 Flash`) as a starting point and still accepts anything
else typed, including a bare prefix — the gateway matches on a display name
and a prefix is enough.

**Picking an Omni model on Image to Video steers the wire prompt, not the
stored one.** Omni is genuinely omni-modal: it decides image versus video
from how the prompt reads, and a plain narrated description reads as a still
image more often than not — the exact failure the gateway reports as
"produced an image rather than a clip". So when `model` matches `/omni/i` and
an image is attached, `"Animate this image into a video: "` is prepended to
what is actually sent, unless the prompt already says "video" or some form of
"animate". The node's own `prompt` output — what a downstream binding or a
re-run sees — is untouched; only the request Flow receives is steered. A Veo
model has no such ambiguity and is never touched.

**The other four are dropdowns fed from the account itself.** `duration`,
`resolution`, `aspectRatio` and `outputCount` are searchable selects backed by
`GET /flow/v1/options`, which reads Flow's live settings panel. So the values
offered are the ones *this* account has — a different service tier may publish
a different set — and the entry Flow is **currently** set to is marked
*"currently set in Flow"*.

That marking is the part worth having. The panel is sticky per project, so an
unset field renders at whatever the last request chose, and until now there was
no way to see what that was without opening Flow in a browser.

Each field keeps its own `enum` as well, and both are load-bearing:

| | What it is for |
| --- | --- |
| the live list | what this account really offers, and what unset will inherit |
| the schema `enum` | validating a graph that arrives with no gateway to ask, and `coerceEnum` turning the dropdown's `"4"` back into the number `4` |

**Image mode has its own two sets, not video's.** It publishes five frame
shapes where video publishes two, and has neither a duration nor a resolution —
so `apiwrapper.image` points at `flow-image-*` and the video nodes at
`flow-video-*`. Pointing the image node at the video list would hide three
shapes it genuinely has.

**No dropdown ever waits for the browser.** Reading the panel opens the
project, leaves agent mode and expands the settings drawer — twice, once per
mode — and measures **past three minutes** on a cold profile. A dropdown that
takes that long is worse than one that is merely generic, so a control fills in
immediately from the values the gateway's own request schema accepts, says it is
showing standard values, and starts a read in the background. By the second open
the account's real list is there with its selection marked.

That fallback is committed as `FLOW_FALLBACK`, and `contract.test.ts` asserts
every value in it against the gateway's OpenAPI document — so it cannot drift
into offering something the request would refuse.

It is deliberately **narrower** than the document in one place. The gateway's
*video* schema accepts all five frame shapes, because it shares one enum with
images, but Flow's video composer only ever offers two — which a live
`GET /v1/options` confirms. Offering `4:3` for a video would be a control the
request accepts and the composer cannot honour.

**One read serves all six dropdowns.** Opening a node inspector resolves every
set at once, and each is its own cache entry — so without a shared memo in
front of them, showing one node's settings would drive that browser through six
opens of the same drawer. A failed read is not held for the full TTL either: a
session that came back must not leave every Flow dropdown generic for another
five minutes.

**A composer label is not a wire value.** The panel says `4s` and `x1`; the
request schema takes `4` and `1`. `flowOptionValue` unwraps those two and
leaves `720p` and `16:9` alone. Getting it wrong would not be a visible
failure — Flow accepts the request and ignores the setting — which is the same
shape as the `download_quality` bug below, and why it is tested rather than
eyeballed.

**`download_quality` is gone.** It was required once, and omitting it was a 422
before Flow was ever reached. The gateway's rewrite removed the field, and
because FastAPI discards a parameter it does not recognise, a node still sending
it fails *silently* — which is what happened, and why clips came back at
whatever the project was last set to while the node reported success. That is
the failure the contract test exists to make loud.

### Flow Ingredients to Video, and a last frame (2026-10-02)

Flow's composer has two image modes, and the gateway now drives both:
- **Frames** takes a Start and an End image. `apiwrapper.flow.image-to-video`
  gained an optional **Last frame** (`last_frame` on the wire): the clip
  animates from one picture to the other.
- **Ingredients** takes one to three **reference** pictures — a character
  sheet, a prop, a place — that hold the subject and style while the prompt
  says what happens. `apiwrapper.flow.ingredients-to-video` sends them as
  `images`, and names them in order on the wire (`withReferences`; a
  reference the prompt never mentions is one the model may ignore). Nothing is
  animated *from* a reference, so a refusal is the prompt's: it is rewritten,
  never sent back up the ADR 0030 frame chain.
- The route refuses a request asking for both modes (422), since Flow uses one
  per generation.

Selectors were captured from the live composer with
`gateway/scripts/flow_probe_composer.py`, which never presses Create. They
are checked against that markup in a real browser
(`tests/wrappers/test_flow_composer_dom.py`).

Proved live on 2026-10-02: Start only; Start + End (the clip opens and ends on
the two pictures); and three references (a red ball rolling past a blue box to
a yellow flower). This supersedes ADR 0035's "Ingredients animates nothing, so
there is no reference-plus-prompt path through Flow".

### Content Idea

The node a content pipeline starts at, and the reason the content templates
only have one box to edit. Three **formats**: a narrated *video* (the default,
unchanged); a *song*, which adds `lyrics` for the music node and writes the
video prompt as a loopable scene; and a *story* in `sceneCount` scenes, which
adds a `styleGuide` — one paragraph fixing the characters, palette and medium
— and `scenes[]`, each `{prompt, line, durationSeconds}` with the style guide
already at the front of every prompt so four separately rendered clips read
as one film. The cartoon template binds `scenes.0.prompt` … `scenes.3.prompt`
to four Flow nodes.

A **running series** needs three more things on a story, and all three
default to what a story always did:

- **`cast`** is a fixed cast and art style. It *is* the style guide, word for
  word. The model is told to use exactly these characters, and whatever it
  repeats back is ignored. A style guide the model reinvents per idea holds
  within one film, and drifts between episodes.
- **`speech: dialogue`** writes the characters' lines into each scene prompt,
  as `<Name> says in <how it sounds>: "…"`, for the video model to voice
  inside the clip. `line` is then that scene's dialogue, and no lyrics are
  asked for.
- **`sceneSeconds`** is the clip length the scenes are written for. The
  default is 8, a Veo clip. Omni can render 10.

A `language` naming Hinglish or Roman script is written in Latin letters, not
Devanagari. `sabzi-squad-short` uses all of these.

Every content workflow used to begin with a subject typed into whichever
generator came first and then retyped — differently — into the thumbnail node,
the title and the description. Changing the theme meant editing four boxes and
hoping they still agreed. This asks a model for **one** concrete idea and
returns it as separate fields:

| Output | What binds to it |
| --- | --- |
| `title`, `caption`, `tags` | the YouTube publisher |
| `thumbnailPrompt` | an image node |
| `videoPrompt`, `negativePrompt` | a video node |
| `musicPrompt` | a music node |
| `hook`, `script` | narration, or a caption burn-in |
| `theme` | passed through, so a second idea node can be given the same one |

**Separate fields, not one `text`, and that is the whole design.** A chat node
with a good system prompt would return the same content — as a single string
every downstream node would have to bind to, and then parse. The binding picker
offers a path per leaf, so `idea.thumbnailPrompt` is one click. That is what
makes the parts individually consumable, and it is the only reason this is a
node rather than a prompt.

The parse is defensive and its failure is **permanent**. A driven web app has no
JSON mode, so the reply is whatever the page rendered: a fence is unwrapped,
prose around the object is ignored, braces inside the script are handled, and
`tags` as an array is accepted. What is refused is a **missing or empty field** —
because that failure is otherwise silent. An empty `videoPrompt` reaches a
generator, generates *something*, and the run goes green having made the wrong
video. A retry would ask the same model the same question, so the error names
the fields and says to try a more capable tier or a more concrete theme.

### Gemini Text/Image to Video

Prompt and optional image, and that is all the Gemini web app's video mode
takes. `model` is fixed at `gemini-3-video` — sent explicitly rather than left
to the gateway's default, so a change on that side is visible here.

Its own pair of nodes rather than a fifth option on Flow's or Qwen's node: it is
a different account, a different quota, and a smaller parameter set than either.

### Deep Research

One node with a provider selector, because here the providers *are* answering
**Gemini is the only provider, and that is the point.** It has a genuine
research mode: it drafts a plan, browses for minutes, and returns markdown with
a numbered source list. Async on the gateway — `POST /gemini/v1/research` →
`202`, then poll. The plan's `title` arrives long before the report and is
shown in the progress line while it works.

ChatGPT, Qwen and Google AI Mode used to be options here and did a one-pass web
search — seconds, links rather than a bibliography. They are gone: that shape is
`antigravity.chat` with web search on, which says what it is rather than calling
itself research.

**Antigravity is deliberately not a second option on this node.** A tool
declares one resource pool for every run of it — the worker's `resourcesFor`
resolves the *lane* per input, never the pool — so a dropdown spanning the
gateway and Antigravity would claim a gateway slot to do Antigravity's work,
and park on the wrong outage when one of the two went away.

`researchTimeout` (1–60 minutes) becomes the gateway's own `timeout` in seconds.
A report that times out is **permanent**, not transient: retrying restarts a
quarter-hour report and spends the quota again, so the remediation names the
field to raise instead.

Fan-out is the graph's job, deliberately: run several of these in parallel and
merge them in a chat node. Which reports to trust and how to reconcile them is a
decision that belongs where it can be seen and changed, not inside a tool.

### Text to Music

`lyrics` takes the words to sing — one line per lyric line, `[Verse 1]` and
`[Chorus]` labels welcome — and the idea node's `lyrics` output binds straight
into it. They go on the wire as "original lyrics, written for this track",
because Gemini's music tool is cautious about words that might be someone
else's and refused a plain `Lyrics:` heading over verses written a minute
earlier. Empty means an instrumental.

**The gateway's music route is synchronous.** It blocks for as long as the
generation takes — its watchdog allows fifteen minutes — and then answers `200`
with the track, so there is no job id, nothing to poll and nothing to resume: a
lost call is a lost generation. The node's per-call timeout is just under
sixteen minutes for that reason, which is far longer than any other gateway
call.

`pro` picks a full-length track over a roughly 30-second clip and costs more
quota; `alsoStoreVideo` keeps Gemini's visualiser beside the audio. The gateway
defaults `download_type` to `both`, so an unwanted visualiser is skipped on this
side as well rather than stored for someone to wonder about later.

The gateway also has a **Flow Music** wrapper, and it is deliberately not an
option here. It differs in every respect — an async job, a Chrome extension
rather than a Firefox profile, a signed-in tab that must be left open, and an
A/B *pair* rather than one track — so it belongs in a node of its own if it is
ever wanted, not as a second value on a dropdown.

### Text to Image

Prompt in, picture out, for whichever of the five accounts is signed in.
`n`, `size` and `quality` are **not exposed**: the gateway accepts all three on
the OpenAI-shaped route and ignores them, because it is driving a composer that
has no such settings. Flow's image route takes a prompt and nothing else, and
Gemini's is a different route again — `POST /gemini/v1/image`, returning the
wrapper's generic `assets[]` rather than an OpenAI-shaped `data[]`, and pinned
to `gemini-pro` because the lighter tiers answer in text instead of calling the
account's image tool.

**Flow's wire prompt is steered toward a still image, the same way as the
video nodes, and for the same reason.** There is no `model` field here to gate
it on — Flow's image route takes no model at all — so this cannot tell
whether the account's current default composer model is the kind that decides
media type from wording. The gateway has reported exactly this failure here
too: "Flow produced video rather than image for this prompt", for an ordinary
scene description. So unless the prompt already says `video`, `animate` or
`clip`, `"Generate a single still image, not a video: "` is prepended on the
wire only — the node's own `prompt` output stays exactly what was typed.

#### Image + prompt → image: Gemini and ChatGPT

**Text to Image** takes an optional *Source image* when its provider is Gemini
or ChatGPT (2026-09-19): the picture goes to the gateway as base64 and the
prompt is the edit — "make the sky purple", "same scene at night". Gemini
uploads it beside a short natural request (its image tool describes instead
of drawing when the prompt names the tool with a picture attached, the same
thing its video route learned); ChatGPT attaches it through its composer's
file input and waits for the upload before sending. Flow's and Qwen's image
routes take a prompt alone — Flow's `Ingredients` is a *video* mode (above),
not image editing — so the field is hidden for them.

Every route that takes a source image:

| Want | Use | Route that accepts the image |
| --- | --- | --- |
| edit or restyle a picture (Gemini) | `apiwrapper.image`, provider Gemini | `POST /gemini/v1/image` |
| edit or restyle a picture (ChatGPT) | `apiwrapper.image`, provider ChatGPT | `POST /chatgpt/v1/images/generations` |
| animate a picture (Flow) | `apiwrapper.flow.image-to-video` | `POST /flow/v1/video` |
| animate a picture (Qwen) | `apiwrapper.qwen.image-to-video` | `POST /qwen/v1/video` |
| animate a picture (Gemini) | `apiwrapper.gemini.image-to-video` | `POST /gemini/v1/video` |

## Progress and cancellation

Generation is asynchronous on the gateway's side: `202 {id, status}`, then
`GET /<wrapper>/v1/video/{id}` until terminal. The node polls inside its own
job, so the existing pipeline reports it — no second job system
([ADR 0005](../adr/0005-a-node-run-is-a-job.md)):

```
5   Preparing the request
10  Submitting to flow
10  Text to video: queued
30  Text to video: running
80  Text to video: completed
85  Downloading the clip
100 Stored
```

Cancelling the job aborts the poll immediately. **It does not stop the
generation** — the gateway has no cancel endpoint, and the provider's own web UI
keeps going. The quota is spent either way.

A *failed status read* is retried rather than treated as a failed run: a gateway
restarting mid-generation does not undo the generation. The wait ends at the
node's own 25-minute deadline, and says the run may still be going.

## Failures, and what each one means

Classified by the gateway's **`code`**, not by the HTTP status — the guide's
§A7 table, reproduced in `packages/apiwrapper-providers/src/errors.ts` and
nowhere else. The status alone got both directions wrong: a `503 busy` was
permanent, a `401 signed_out` was "wrong API key".

| Gateway answer | Classified | What it usually is |
| --- | --- | --- |
| Connection refused, or the tunnel's own `502`/`530` page | **parks** (`UPSTREAM_DOWN`) | The gateway is down, restarting, or its machine asleep. Waits without spending attempts; resumes when `/health` answers (up to 6 h). |
| The SSRF guard refusing the gateway's address | permanent | Its host is not in `HTTP_ALLOWED_HOSTS`. |
| `401 signed_out` | **parks** (`SIGNED_OUT`) | Every account of that provider is signed out. The one failure that needs a person; the remediation names the site and the browser profile, Discord is told, and the node resumes once the provider reports ready. |
| `401 invalid_api_key`, `403` | permanent | The credential's API key does not match `WRAPPER_API_KEY`. |
| `400`, `404`, `422` (`model_not_found`, `conversation_not_found`, `unsupported_content`, `context_length_exceeded`) | permanent | The request is wrong; the detail names the field. |
| A content-policy refusal ("third-party content providers", "violates our policy", "edit your prompt") | permanent (`CONTENT_REFUSED`) | The prompt or source image, the same on every account. Never walks the roster; the video nodes rewrite the prompt (below). |
| `422` on a media route with the provider saying "try again" | transient | Gemini's tool hiccupped on that account. The node walks the other accounts first. |
| `422` on a media route otherwise | permanent | The provider produced no media for this prompt. Retrying the same prompt fails the same way. |
| `429 rate_limited` / `blocked` | transient, ≥ 60 s (`RATE_LIMITED`) | Quota, or a challenge; the gateway benches the account for ~45 minutes and moves on. |
| `503 busy` | transient, `Retry-After` | Every slot stayed full for the queue wait — the lane allows more than the gateway does. |
| `503 provider_unavailable` / `no_account` / `browser` | **parks** (`UPSTREAM_DOWN`) | A browser restarting, the extension reconnecting, every account cooling. Nothing was submitted. |
| `504 timeout`, `502 upstream_error` on a chat route | transient | |
| `504 timeout`, `502 upstream_error` on a media route | **permanent** | The generation may have happened and spent quota. Flow's `/video/generate` 504 names the job to poll. |
| `5xx` whose detail is a browser trace ending on a sign-in page | permanent | The account is signed out and the health check has not noticed yet. |
| Poll: `404` on a known job id | transient | The gateway restarted and lost the job. The checkpoint is cleared and it is resubmitted once. |
| Poll: any other failed read | keeps waiting | The generation is still going; the node's deadline ends the wait. |
| Job `failed` / `timed_out` | permanent | The provider's reason, verbatim. Except Flow's "produced image rather than video" (and the reverse on the image node), which is transient once. |
| Job `failed`: "The gateway shut down before this job started." | transient | A Flow video still in the gateway's queue when it stopped. It never started and nothing was charged; the checkpoint is cleared and it is resubmitted. |

A transient error carries the gateway's `Retry-After`; the worker waits the
longer of that and the tool's own backoff, jittered. `idempotent: false` and
two attempts on every media node: a retry re-submits a real generation against
a personal account's quota.

**Every node reports where its answer came from.** The run page's *metadata*
carries `provider`, `route`, `account`, `gatewayJobId`, the model, and the
gateway's response with anything base64-shaped elided; *metrics* carry the
gateway time and bytes. Every gateway call is one worker log line — `POST
/flow/v1/video → 202 in 1.2 s (account …)`, `→ 503 busy, Retry-After 30` — so
a failure can be traced without opening the gateway's own log.

**A retry resumes the render it already paid for**
([ADR 0023](../adr/0023-a-gateway-job-id-is-a-checkpoint.md)). The gateway's
job id is saved to the job row the moment it is issued, so an attempt that
follows a worker crash, a transient failure or *Retry failed nodes* finds it,
skips the submission, and polls — the event trail reads
*resuming gateway job … submitted by an earlier attempt*, and the metadata
carries `resumed: true`. Only a `404` (the gateway itself restarted) or the
gateway's own `failed` verdict clears it. A permanent poll-deadline failure
deliberately keeps it, so the operator's retry collects a slow render rather
than ordering another.

**A queued Flow video is not a slow one.** The gateway queues Flow video and
paces every account itself (gateway `docs/integration.md`, *What changed
2026-09-11*): one render per account at a time, in batches of
`FLOW_VIDEOS_PER_BATCH` (the gateway's `.env`; two as shipped) — a random
45–120 s pause between clips, then an 8.5–12.5 minute rest. The lab's `flow`
lane is one slot per usable account, so every account is kept rendering; the
A submission is always a `202`; a job
behind a busy roster waits in `queued` with `queue_position`,
`estimated_start_at` and `waiting_for`, and the node's progress line repeats
them — `queued — #2, waiting for the account's rest between batches, starts
~14:05 UTC`. So the Flow video nodes split their deadline: up to **65
minutes in the queue** (`FLOW_QUEUE_WAIT_MS`), then the 25-minute render budget
counted from when the job is first seen `running`, inside a 95-minute tool
timeout. A deadline counted from the submit failed a job that was only in line.
Queue expiry is permanent and keeps the checkpoint, so a retry picks up the
same place in line. The lab no longer paces Flow video (`paceFlow` is image
only); a four-scene chain would otherwise sit through it four times for
nothing.

**An outage parks; it does not fail the run**
([ADR 0028](../adr/0028-an-outage-parks-a-refusal-is-rewritten.md)). A job
coded `UPSTREAM_DOWN` or `SIGNED_OUT` goes back to the queue with its attempt
given back and `outageSince` set — the Jobs page reads *waiting for the
upstream to come back* — and the worker's gateway watcher releases it within
a minute of `/health` answering. Six hours without an answer fails it.

**A refused prompt is rewritten, not re-asked elsewhere.** On
`CONTENT_REFUSED` the video nodes ask Gemini (same gateway) for a version
without named styles, brands, real people, film lines or lyrics, and submit
that on the next attempt — up to two rewrites, then a permanent failure and a
Discord alert carrying the prompts. The output's `sentPrompt` shows what was
actually submitted; `prompt` stays what the graph supplied.

**A run does not die with one node** ([ADR 0022](../adr/0022-a-failed-node-does-not-cancel-its-siblings.md)).
A failed clip skips only what depended on it; the track generating beside it
finishes and is kept. **Retry failed nodes** on the run page re-runs the failed
nodes and their collateral from what already exists.

## Limits

- **A source image travels as base64**, capped at the gateway's own 32 MB. The
  gateway cannot fetch from this lab's storage — the artifact route is
  authenticated and the host is often not reachable from there. An oversized
  image is refused before the encode, with a remediation pointing at the
  Thumbnail node.
- **A downloaded clip is capped at 512 MB** and streamed socket → bucket.
- **Gemini video needs remaining daily video quota** on that account. There is
  no way to ask in advance; the job fails and says so.
- **Flow's variation count is a real cost.** `output_count` decides how many
  takes one submission produces, and each is charged. The node sends 1 unless
  told otherwise, because the composer's own setting is sticky per project.
- **`APIWRAPPER_POLL_INTERVAL_MS`** overrides the 10-second poll interval
  (jittered ±30%, per the guide's "every 10–30 s, never in a tight loop"). A
  gateway on loopback can afford to be asked more often.
- **`APIWRAPPER_FLOW_PACING_MS`** is the pause before each Flow *image*
  submission — 30 s by default, jittered ±50%, `0` disables it. Flow's rate
  limit is per browser profile and a challenge benches it for 45 minutes
  (§B5). Video is paced by the gateway's own queue instead.
- **Flow video runs in batches of two per account, then a ~10 minute rest.**
  A template that renders more clips than the accounts have ready — the
  four-scene cartoon, twice in a row — finishes, but its later scenes wait out
  a rest. `GET /flow/v1/limits` shows each account's `state` and
  `resting_until`.
- **Nothing on this gateway streams.** No SSE, no chunked answers — every route
  returns one JSON body, and the long ones simply take a long time. So a chat
  node reports progress lines and returns one final `text`; there is no partial
  output to show, and `ToolContext` has no channel for one anyway.
- **An empty answer is a failure.** A driven web app returns `""` when the page
  never rendered a reply — a challenge, a silent sign-out, a layout change.
  Passing that on as a successful empty string is how a whole workflow completes
  having done nothing, so the chat nodes refuse it.
- **Qwen's reasoning is discarded** by the gateway before the lab sees it.
  Gemini's is returned, in `thoughts`.
- **A chat answer may take five minutes** — that is the gateway's own
  per-provider request timeout, and these nodes allow six so the gateway is the
  one that gives up and the one that says why.

## Security

The gateway's base URL and key are a vault row, opened in the worker at execute
time. Neither reaches the browser, the workflow JSON, an export, or a log line
([credentials.md](../credentials.md)). The provider credentials themselves —
Google, Qwen — never come near this lab at all: they are cookies in a Firefox
profile on the gateway's machine.

Every call goes through `ctx.http`, so the SSRF policy, the redirect cap, the
size cap and cancellation apply ([http-safety.md](../http-safety.md)). A gateway
on a private address is an *exemption* the operator grants by naming the host —
`HTTP_ALLOWED_HOSTS` is not an outbound allowlist and adding a public host to it
does nothing.

## Reaching a desktop gateway from the server

The gateway runs *on* the server now (ADR 0033), and this section is the
alternative it replaced: a gateway left on a desktop, reached over a
Cloudflare Tunnel carrying inbound traffic only. It still works as a second
credential — a residential IP is challenged less often — and
`scripts/gateway-tunnel.sh`, run on the desktop, sets it all up. The parts
specific to this gateway:

**`/agent` is refused from outside.** The first ingress rule answers 404 for
that path before anything reaches the gateway:

```yaml
ingress:
  - hostname: gateway.example.com
    path: ^/agent
    service: http_status:404
  - hostname: gateway.example.com
    service: http://127.0.0.1:8000
  - service: http_status:404
```

It is an unauthenticated WebSocket that drives the operator's signed-in
Chrome — the most dangerous surface here — and the extension connects to
`ws://127.0.0.1:8000/agent` locally, so it never needs the tunnel. Ingress
matches top-down, so this rule must come first. The script verifies the 404
and refuses to leave the tunnel published if it does not get one.

`GET /flow/files/{name}` stays reachable, and must: the lab fetches it to store
an artifact. It is the one route the gateway deliberately leaves unguarded, and
its `uuid4().hex` names are the only thing defending it.

**Two settings the gateway must have before it is published.** Both default to
blank, which is defensible on loopback and not behind a hostname:

- `WRAPPER_API_KEY` — blank means every generation route is open.
- `PUBLIC_BASE_URL=https://gateway.<domain>` — `links.py` returns a relative
  path rather than guessing, so without this the `url` on every Flow asset
  comes back pointing at `127.0.0.1` and the server cannot fetch it.

Both are read at *gateway* level with a bare `os.getenv`, not through the
per-wrapper `pydantic-settings` that loads `.env` — along with
`BROWSER_AGENT_TOKEN` and `BROWSER_AGENT_ORIGIN`. The systemd unit therefore
starts the gateway with `set -a; . ./.env` rather than an `EnvironmentFile=`.
Miss that and the `/agent` socket comes up with no token at all.

**`HTTP_ALLOWED_HOSTS` is not needed and must not be set for this.** That
variable is an exemption list for *private* addresses. Once the gateway is a
public HTTPS host it needs no entry, and adding one does nothing while
suggesting the guard works the other way round.

**Cloudflare rather than ngrok**, because the responses are media: a Veo clip
or a Gemini music track is tens of megabytes and every one crosses this link.
ngrok's free tier meters that at roughly a gigabyte a month, and running out
looks exactly like the gateway going down.

## TikTok Ads Creative Studio (`tiktok-ads`)

`apiwrapper.tiktok-ads.video` (Text to Video / Image to Video) is proven
live, end to end, multiple times: real submissions, real rendered clips,
real downloads. Modelled on Qwen's shape — a single Firefox-sourced account,
an async `/v1/video` job the node polls — but the composer itself is
TikTok's own "Ks" design system, whose custom element tag names are
per-build-hashed (`ks-button-1-1-1z`, not `ks-button`). Every selector in
`gateway/src/wrappers/tiktok_ads/client.py` is therefore text, an aria-label,
a `data-chatbox-part`/`data-e2e` attribute (deliberate, unhashed structural
markers), or an icon component's own tag name (also unhashed) — never a
build-hashed tag or class. Its module docstring is the map of which is which.

**Two first-load overlays must be cleared before the composer is reachable
at all**: an AI-disclaimer modal whose Accept button does nothing until the
terms text is scrolled to the bottom (nothing marks it `disabled`), and a
one-time driver.js product-tour popover. Both are handled automatically.

**The composer has a reproducible typing bug**: the first character typed
into an empty document is sometimes — not always, confirmed both ways live —
relocated to the very end of the content. Fixed by typing a throwaway
leading character and deleting it from whichever end it actually landed on
(`_type_prompt`), verified clean across ten consecutive prompts including a
one-character one.

**Submission navigates away**, within about two seconds, to a per-type
results page (`.../image-to-video?subApp=.../TextToVideo` for Text to
Video) — never rendered inline. That page lists recent jobs as cards;
progress only updates on a page *reload*, and a job's prompt is echoed back
verbatim, which is how the node finds its own card rather than another
job's. An earlier version of this matching walked a fixed number of DOM
ancestors from the prompt text and could return a *different, already-
completed* job's video for a card still at 8% — fixed by climbing only to
the smallest ancestor containing exactly one of the two literal end-of-card
phrases ("Ads Manager" / "Check back in 5-10 minutes.").

The finished clip is TikTok's own CDN and needs an explicit
`Referer: https://ads.tiktok.com/` header to download (a plain `fetch` from
inside the page is refused by the CDN's CORS policy; `page.request.get`
with that header works).

**`apiwrapper.tiktok-ads.showcase-product` is not implemented.** Public docs
describe Showcase Products as avatar-based (upload a product photo, pick a
digital avatar, the avatar holds/tries on/showcases it) — checked live and
not found anywhere on this account: not in the mode dropdown (which offers
exactly three options — Text to video, Image to video, Reference to video —
none of them Showcase Products), not on the Image tab, not under Trends, not
in the Products catalog (which is a product-info store, not a generation
tool). It may be region- or account-tier-gated. Calling it raises
`NotImplementedError` rather than silently driving a different mode and
mislabelling the result.

Cookie export: `exporter.py` recognises a TikTok Ads Manager login
(`sessionid_ads` / `sid_guard_ads` / `sid_tt_ads` on `.tiktok.com`) alongside
the other providers — run the usual one-liner from Settings → Gateway once
signed in to `ads.tiktok.com` in Firefox.

**Browse Inspiration**: `tiktok-ads` is a normal provider in the admin
session roster (`gateway/src/gateway/admin/accounts.py`'s `PROVIDERS`),
pointed at the inspiration/templates tab rather than a sign-in page — so
Settings → Gateway's account row shows "Browse Inspiration" where every
other provider shows "Fix challenge", reusing the same noVNC mechanism.

**`POST /tiktok-ads/v1/inspiration/capture`** takes `{index}` — which
"Create your own" card, 0-based, left to right then top to bottom — and
opens the tab in its *own* fresh browser, clicks that card, and reads its
Industry, Use cases, Description and ready-made Prompt, plus the example
clip. **This is deliberately not synced to the live "Browse Inspiration"
view**: that noVNC session is a bare stock-Firefox subprocess
(`DisplayManager.open()` always launches one, never Playwright), with no
automation handle shared with this wrapper's own browser — reading "whatever
the operator is looking at" would need a `DisplayManager` change affecting
every other provider's sign-in flow too. A card also carries no name or id
anywhere in its DOM until opened (checked `title`/`aria-label`/every
attribute up its ancestor chain), so position is what the operator reads off
the live view and passes back, not an identity the lab could look up. The
API's `GatewayService.captureInspiration` calls this, appends the result to
`node_memory` under `tiktok-ads:inspiration`, and saves a real example clip
as a kept `UPLOAD` artifact (reference, not generated output) — reachable
from Settings → Gateway's "Capture template" button and visible after in the
Ad Gallery (`/ad-gallery`, `docs/tools/` has no page of its own for it yet —
it is dashboard-only, reusing the Files page's artifact grid filtered to
`metadata.kept` video artifacts).
