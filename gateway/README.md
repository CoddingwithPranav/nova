# The gateway

The home lab's browser-session gateway: one Python project, one FastAPI server, one OpenAPI
document, over the consumer web apps that have no public API — Google Flow, Gemini, ChatGPT and
Qwen — plus Google Antigravity. Every wrapper drives a signed-in account, and may rely on private
web protocols a provider can change without notice.

**In the lab it runs as the `gateway` container** (`docker/Dockerfile.gateway`, `docker/compose.yml`
at the repository root), reached as `http://gateway:8000` and never published. Its browser
sessions are imported from an operator's desktop or signed into through the gateway's own Firefox
on a virtual display — both from the lab's **Settings → Gateway** — see [`docs/oracle-vm.md`](docs/oracle-vm.md)
and ADR 0033 in the lab's `docs/adr/`.

## Run it by hand

```bash
cp .env.example .env
./run.sh
```

The first run installs the project and Playwright's Firefox. Open <http://127.0.0.1:8000/docs> for
one Swagger UI covering every wrapper, or use the committed `openapi.json`. The gateway prefixes routes:

| Prefix | Provider |
|---|---|
| `/antigravity` | Antigravity: Gemini 3.x, Claude 4.6 and GPT-OSS through Google's agent backend (OAuth, multi-account, streaming chat, images, tools, web search, scene videos) |
| `/gemini` | Gemini web account (images, video, music, deep research) |
| `/chatgpt` | ChatGPT web account (chat, images, web search) |
| `/flow` | Google Flow (Veo video, images; multi-account) |
| `/qwen` | Qwen (video generation, images, web search) |

For example, Gemini text generation is
`POST http://127.0.0.1:8000/gemini/v1/generate`, while ChatGPT chat is
`POST http://127.0.0.1:8000/chatgpt/v1/chat/completions`.

## OpenAI-compatible endpoints

Each chat provider is its own OpenAI-compatible API under its own prefix - point
any OpenAI SDK's `base_url` at it and send `WRAPPER_API_KEY` as the API key:

| Provider | `base_url` |
|---|---|
| Antigravity (`model`: one of `GET /antigravity/v1/models`, e.g. `antigravity-gemini-3.5-flash`, `antigravity-claude-opus-4-6-thinking`) | `http://127.0.0.1:8000/antigravity/v1` |
| ChatGPT | `http://127.0.0.1:8000/chatgpt/v1` |

```python
from openai import OpenAI

antigravity = OpenAI(base_url="http://127.0.0.1:8000/antigravity/v1", api_key=WRAPPER_API_KEY)
print(antigravity.chat.completions.create(
    model="antigravity-gemini-3.5-flash", messages=[{"role": "user", "content": "hello"}]
).choices[0].message.content)
```

Each prefix serves `POST /v1/chat/completions` (plain or `stream: true`) and
`/v1/conversations` for **server-side chat history**: create a conversation, pass
its `conversation_id`, and send only the new message each turn. Gemini and Qwen
have no chat completion any more - only their media and search routes remain.

Antigravity's chat is the wrapper's own, not the gateway's translation layer, so
it streams token by token and takes `image_url` parts (data URLs, `/files/...`
references, http(s) links), OpenAI function `tools`, `web_search: true` (Google
Search grounding) and `reasoning_effort`.

Behind them:
- **Parallel requests.** Each account serves a few requests at once, spills onto
  the next signed-in account when busy, and falls back to another account of
  the *same* provider once if one fails.
- **Warm sessions.** A keep-alive loop checks every provider every few minutes,
  without sending messages, so sessions stay warm.
- **Signed-out is the one hard error.** It is reported as 401 `signed_out`; every
  other failure is retried, routed around, or answered with a clear `Retry-After`.

**Read [`docs/integration.md`](docs/integration.md) before building on these.** It
covers timeouts, retries, concurrency limits and every error code.

## A desktop gateway, behind a tunnel

`./run.sh` binds loopback. The lab's own deployment does not need more: it reaches the container
over the compose network. A *second* gateway on a desktop — worth having when a residential IP is
challenged less than the server's — is published with the lab's `scripts/gateway-tunnel.sh`, which
creates a Cloudflare Tunnel, installs two user services (`homelab-gateway.service`,
`cloudflared-gateway.service`) and proves `/health` answers through the public hostname. It refuses
to publish with `WRAPPER_API_KEY` blank, because blank means every generation route is open. Add the
result in the lab under Settings → Gateway → Add gateway.

`POST /gemini/v1/video` and `POST /qwen/v1/video` also accept an optional `image` to animate
(image-to-video): a `/files/<name>` reference from an earlier generation, an http(s) URL, or
base64. Both remain async jobs — poll `GET /<wrapper>/v1/video/{id}`.

The Gemini wrapper takes its session from a local **Firefox** profile: stay signed in at
gemini.google.com in Firefox and no cookies need to go into `.env`. It re-reads that profile
every `GEMINI_SESSION_REFRESH_INTERVAL` seconds, so signing back in in the browser revives the
wrapper without a restart. While the session is degraded it retries from
`GEMINI_SESSION_RETRY_INTERVAL` (60s, doubling), and a request that hits an expired session
renews and retries once, so a mid-flight expiry does not surface as a 401. Set `FIREFOX_PROFILE_DIR` if your profile is in an unusual location,
or `SECURE_1PSID`/`SECURE_1PSIDTS` to override the browser entirely. When no session is
available the gateway still starts and `GET /gemini/health` returns `503` naming the problem.
Wrapper startup happens when that wrapper is called, so one failing wrapper does not prevent
the gateway or the other wrappers from serving requests.

**Sessions recover themselves.** These credentials only stay fresh while Firefox has the site
loaded, so with the browser closed the cookies on disk go stale and every browser-backed
wrapper (Gemini, ChatGPT, Qwen) degrades. Rather than report `503` and wait
for you, the wrapper loads the provider's page in Firefox itself and re-reads the profile —
invisibly, in a headless instance that is shut down again immediately, so no window appears
and your own browser is never blocked. If a Firefox is already running the page just becomes a
tab in it. This happens when the gateway starts, whenever a session check or a request fails,
and again whenever a request needs it. Set `FIREFOX_AUTO_OPEN_MODE=window` when a provider
wants a real sign-in and you need a visible browser to do it in, or `FIREFOX_AUTO_OPEN=false`
to turn the whole thing off. Background refresh uses Firefox's native headless mode and does
not need `DISPLAY`; only a visible sign-in does. Leaving the provider tabs open (or pinned)
keeps the cookies rotating on their own and avoids all of this. On a server the gateway
runs as a container with no Firefox of its own: sessions are imported from a desktop
through the lab's dashboard, or signed into through the gateway's own Firefox on a
virtual display — see [`docs/oracle-vm.md`](docs/oracle-vm.md) and the `/admin` routes.

The gateway enables CORS for local browser clients.

## Layout

```
src/
  gateway/             the gateway: proxies to each wrapper, merges one OpenAPI doc
    openai/            each provider's OpenAI-compatible routes, history, keep-alive
  core/                everything shared
    accounts.py        one account per Firefox profile holding a session
    pool.py            AccountPool: run() for text (slots, spill-over, fallback),
                       rotation for generation
    browser_client.py  the Playwright lifecycle: liveness, recovery, backoff
    errors.py          SignedOutError / PoolBusyError, shared by every wrapper
    lease.py           one process per browser profile, across processes
    prompts.py         flatten(): an OpenAI messages array -> one composer prompt
    media.py           image inputs (/files, http(s), base64)
    firefox/           the only place that reads the user's browser
    bundle.py          session bundles: what travels between machines, how an import merges
    display.py         the virtual display (Xvfb + x11vnc) a person signs in through
  gateway/admin/       /admin/sessions: the roster, the import, display sessions
  wrappers/            one package per consumer web app
var/                   every runtime artefact
  profiles/            browser profiles, one directory per account
  firefox-source/      imported source profiles (FIREFOX_PROFILE_ROOTS), one per account
  cookies/             gemini-webapi's cookie cache
  output/              generated media, served at /files/<name>
  chat.sqlite          server-side chat history (CHAT_DB_PATH)
```

`var/` is the only directory the gateway writes to, and the only one in
`.gitignore` — deleting it costs nothing but a re-sign-in and the generated media.

## Multi-account

**Gemini, ChatGPT and Flow each run over as many accounts as you have signed in.**
Discovery is automatic: any Firefox profile holding a session for that provider
becomes an account, so adding one is a sign-in in a new Firefox profile and never
a config change. `GET /<wrapper>/v1/accounts` lists them.

Only the **quota-bound** routes rotate — image generation everywhere, plus video,
music and deep research on Gemini, and video on Flow. Plain text prefers one
primary account, which keeps a single browser warm for chat instead of one per
account, and only spills onto another when the primary's slots are all busy or
it fails. Pass `account` to pin a particular one.

An account whose session has gone stale is set aside and the next one tried, so
one signed-out profile costs a retry rather than the request.

## The wrappers

- `wrappers/antigravity` — Google's Antigravity agent backend over the agy CLI protocol, in
  Python. Sign in with `POST /antigravity/auth/login` (Google OAuth; the consent page redirects
  to `http://localhost:51121/oauth-callback`, which the gateway listens on while a login is
  pending — or paste the redirect into `POST /antigravity/auth/callback`). Accounts persist
  under `var/antigravity/`; `x-antigravity-account-id` picks one, else the default. A caller
  may instead bring its own Google access token in `x-antigravity-access-token` — that is how
  the home lab's credential vault uses it. Nine models (`GET /v1/models`: Gemini 3.1 Pro,
  3.5–3.8 Flash, Claude Sonnet/Opus 4.6 Thinking, Gemini 3.1 Flash Image, GPT-OSS 120B),
  `GET /v1/quota`, server-side `/v1/conversations` with regenerate / edit-and-resend / tool
  results, and `/v1/media` attachments (upload or fetch by URL). One request at a time per
  account; a 429 parks that account for its `Retry-After`; no automatic rotation. The lab
  itself reaches Antigravity in-process (its ADR 0032) and never through this prefix.
- `wrappers/gemini` — existing personal Gemini web-account wrapper. Text, image and
  video generation all run through the Gemini web app's own tools; video uses Veo through the
  Pro model, so `/gemini/v1/video` needs an account with remaining daily video quota.
  **Music:** `POST /gemini/v1/music` defaults to `pro: true`, which writes a full-length
  (~2 minute) track; set `pro: false` for the short (~30 second) clip. A long track can take
  several minutes — if it outlasts the wrapper's patience the reply is a 504 naming
  `GEMINI_WATCHDOG_TIMEOUT` to raise.
- `wrappers/chatgpt` — ChatGPT web account driven with Playwright: chat, image generation and
  web search. Reads the signed-in session from Firefox; no OpenAI API key. `conversation_id`
  from a reply can be sent back to continue that chat; an unknown id just starts a new one.
- `wrappers/flow` — Google Flow video and image generation, driven with Playwright in headless
  Firefox. **Multi-account:** every Firefox profile holding a signed-in Google session becomes
  an account automatically — including profiles Firefox has dropped from `profiles.ini` but left
  on disk — so adding another Pro account means signing into it in a new Firefox profile and
  nothing else. `GET /flow/v1/accounts` lists them with their emails and credit balances plus a
  combined `total_credits`; when Flow does not show a balance for an account it is `null` and
  `credits_complete` is `false`, so a partial sum is never mistaken for the real one.
  A request with no `account` rotates over the ready accounts, and the response says which one
  served it. That is a safety measure as much as a throughput one: Flow's rate limiting is per
  browser profile rather than per account, so rotating profiles is what keeps each one cool. An
  account Flow rejects is rested for `FLOW_COOLDOWN_SECONDS` and never retried — each rejected
  request raises that profile's score further.
  **Video queue:** every video request is accepted and queued. Each account renders one video
  at a time and is paced like a person: a batch of `FLOW_VIDEOS_PER_BATCH` (default 2, max 10)
  videos with a random 45-120 s pause between them (`FLOW_VIDEO_GAP_MIN_SECONDS` /
  `FLOW_VIDEO_GAP_MAX_SECONDS`), then a rest of about `FLOW_VIDEO_REST_SECONDS` (default 600,
  jittered 8.5-12.5 min) from when the batch's last video finished. That is roughly 7 videos an
  hour per account, and the total follows sign-ins and cooldowns on its own. Jobs start first
  come, first served on the free account with the most batch left; a queued job reports
  `queue_position`, `estimated_start_at` and `waiting_for`. A pinned `account` waits for that
  account without blocking others. `GET /flow/v1/limits` shows each account's state (`ready`,
  `pausing`, `resting`) and the queue. A slot is spent when the prompt is submitted — a job
  that fails before that gives it back and causes no pause — and batches and rests survive
  restarts (queued jobs do not). Images are not queued. Consumers: see "What changed" at the top of [docs/integration.md](docs/integration.md).
  **Three things it does:** text to video and image-to-video via `POST /flow/v1/video`
  (202 plus a job id to poll at `GET /flow/v1/video/{id}`) or `POST /flow/v1/video/generate`
  (waits and returns the clip in one call, answering 504 with the job id if the render outlasts
  the wait, so a slow generation is never lost); and text to image via
  `POST /flow/v1/images/generations` (about 60s).
  **Image to video:** pass `image` — a `/files/<name>` from an earlier generation, an http(s)
  URL, or base64 (a `data:` prefix is optional, so another system can post an image inline).
  The wrapper uploads it into the project, answers Flow's "Rights to use this image" prompt —
  your submission of your own image to your own account is that affirmation — switches the
  composer to Flow's `Frames` mode, and selects the upload as the clip's *first frame*. That last step is the one that matters: Flow's
  other image control, `Ingredients`, supplies reference images for style and subject and
  animates nothing, and the frame picker only lists media already in the project — so the upload
  has to happen first. If the frame cannot be set the job says so in `text` rather than quietly
  returning a clip made from the prompt alone.
  **Settings:** pass `duration` (4/6/8/10 seconds), `resolution` (`360p`/`720p`),
  `aspect_ratio` (`16:9` `9:16` for video; images add `4:3` `1:1` `3:4`) and `output_count`
  (`1`-`4`, how many variations one submission makes) and the wrapper sets them in Flow's
  composer panel, which is what actually decides the output rather than the prompt's wording.
  Verified end to end: `duration: 6, resolution: "360p", aspect_ratio: "9:16"` returns a
  360×640 clip of exactly 6.0s. Only what you name is touched; the panel is sticky per project,
  so `output_count` is worth setting — a project left on `x2` quietly bills two generations per
  request. The wrapper always states the output *kind* there too, and verifies what came back —
  a video request that produces a still image fails the job rather than returning a JPEG as if
  it were a clip. The kind (and `Frames` for image-to-video) is required; the rest are
  preferences — accounts differ, and one may have no duration control at all — so a value the
  account does not offer is skipped, the video is made with its default, and the job's `text`
  (an image's `note`) says what was skipped.
  **`GET /flow/v1/options`** reports what the composer actually offers, read from the live
  panel rather than a hardcoded list, with each control's current value:

  ```json
  {"account": "...",
   "video": {"duration": {"options": ["4s","6s","8s","10s"], "selected": "8s"},
             "resolution": {"options": ["360p","720p"], "selected": "720p"},
             "aspect_ratio": {"options": ["16:9","9:16"], "selected": "16:9"},
             "output_count": {"options": ["x1","x2","x3","x4"], "selected": "x2"},
             "source": {"options": ["Frames","Ingredients"], "selected": "Frames"}},
   "image": {"aspect_ratio": {"options": ["16:9","4:3","1:1","3:4","9:16"], "selected": "16:9"},
             "output_count": {"options": ["x1","x2","x3","x4"], "selected": "x2"}}}
  ```

  The two modes genuinely differ — Image has five ratios and no duration or resolution at all —
  and a different service tier may differ again, which is why it is read rather than assumed.
  Add `?account=<id>` to ask a particular account.
  **Agent mode is off.** Flow's creation agent is on by default in a new project, and while it
  is on the composer's settings panel is collapsed to nothing — which is what made `duration`,
  `resolution` and the output kind unsettable. The wrapper turns it off on every generation
  (`mode: "agent"` opts back in). A project that has *already* been used in agent mode loses the
  toggle permanently, so each account works in a project the wrapper creates for itself rather
  than in whichever project happened to be most recent.
  **How results are found:** from Flow's own RPC traffic (`wrappers/flow/rpc.py`). The app
  talks to `flow.google.com/_/.../batchexecute`; the reply to a submission names the new media
  id, and every download URL is `flow-content.google/{image|video}/<media_id>`, so the wrapper
  follows *this* request's id to its signed URL instead of guessing. A submission is recognised
  by its known rpc id or by the prompt it echoes plus a media id that was not on the page
  before, which also finds calls nobody has captured yet. If none of that matches it falls back
  to diffing the project's media grid (a tile that was not there before), and logs that it did.
  Each account resolves its own Flow
  project on first use, because a project belongs to one account.

- `wrappers/qwen` — Qwen driven with Playwright: **video generation** (Wan), image
  generation and web search (its chat completion was removed). Reads the session from Firefox (cookies plus the localStorage
  token); stay signed in at <https://chat.qwen.ai> there. Video is an async job:
  `POST /qwen/v1/video` returns a job id, then poll `GET /qwen/v1/video/{id}`.

Read the README in the wrapper you want to run. Do not expose a wrapper publicly without
setting its `WRAPPER_API_KEY`.
