# Consumer guide: integrating with the gateway

How another project should use every API this gateway offers, so the
integration is correct, efficient and safe, and keeps working through the
failures these services have.

- **What changed (2026-09-11)**, just below, covers the Flow video queue and
  its human-like pacing (batches, pauses, rests), and the new fields on every
  video job.
- **Part A** covers what every consumer must know, whichever API you call.
- **Part B** is the per-provider reference: every route, its fields, what it
  costs, and its pitfalls.
- **Part C** is a checklist to go through before shipping an integration.

Schemas for every route: `GET /docs` (Swagger UI) or `openapi.json` in this
repository.

---

# What changed (2026-09-11): Flow video queue, human-like pacing, reliable results

### Update: batches and rests instead of an hourly cap

The first version of the queue gave each account 2 videos per rolling hour.
It now paces each account the way a person would, which is much faster:

- **Batch**: 2 videos, one at a time (`FLOW_VIDEOS_PER_BATCH`).
- **Pause**: 45-120 s, at random, between the two videos of a batch, counted
  from when the first one finished.
- **Rest**: about **10 minutes** after the batch's last video finished
  (`FLOW_VIDEO_REST_SECONDS=600`, each rest drawn at random from 8.5-12.5 min),
  and then the next batch starts.

With 3 accounts that is about **20 videos an hour** instead of 6. At most it is
2 submissions per account per ~10 minutes, well under Google's ~14. If you read
`GET /flow/v1/limits`:

| Before | Now |
|---|---|
| `window_seconds` | `rest_seconds` (plus `gap_seconds: [min, max]`) |
| `total_per_window` | `total_per_batch` |
| `waiting_for: "hourly video budget"` | `"a short pause between videos"` or `"the account's rest between batches"` |
| – | per account: `state` (`ready` / `pausing` / `resting` / `busy`) and `resting_until` |

The old environment names (`FLOW_VIDEOS_PER_ACCOUNT_PER_HOUR`,
`FLOW_VIDEO_WINDOW_SECONDS`) are still read, as the batch size and the rest.

**Read this first if your integration already sends Flow videos.** Flow videos
now go through a queue on the gateway. Every request is accepted, but a video
may wait before it starts. Each job now tells you its place in line and when it
should start.

### Why

Google blocks a browser profile for "unusual activity" at roughly 14 Flow
submissions in 10 minutes. A blocked account is out for ~45 minutes, and
pushing through makes it worse. Until now a burst from the lab could walk
straight into that, and the lab saw an opaque failure. The gateway now paces
every account itself, so generation is **predictable**: nothing is refused,
nothing gets an account blocked, and every job says when it will run.

### The rules

| | |
|---|---|
| Queued | **Flow videos only**: `POST /flow/v1/video` and `/flow/v1/video/generate`. Images are free and never wait. |
| One at a time | Each account renders **one video at a time**. With 3 accounts, up to 3 videos render at once, one per account. |
| Pacing | Each account works like a person: a **batch of 2 videos** (`FLOW_VIDEOS_PER_BATCH`, max 10) with a random **45-120 s pause** between them (`FLOW_VIDEO_GAP_MIN_SECONDS` / `_MAX_`), then a **~10-minute rest** (`FLOW_VIDEO_REST_SECONDS`, jittered 8.5-12.5 min) from when the batch's last video finished. Nothing runs on a fixed cadence. This is the ban protection. |
| Total | 2 per batch × the accounts that are **usable right now** (signed in, and not cooling after Google pushed back). It grows and shrinks on its own. Today: 3 accounts ≈ **20 videos/hour** (a cycle is ~2 renders + a pause + a rest ≈ 17 min). |
| Order | First come, first served. Each job goes to the free, usable account with the most batch left. An account that won't start is skipped, and the job goes back to the front of the line. |
| Never refused | Busy, pausing and resting accounts are **not errors**: the job is accepted (**202**) and waits. The only refusal is **503** when no account could ever run it (none configured, or every one signed out), because that needs a person. |
| Pinned `account` | Honoured. The job waits for **that** account and is never moved onto another account's credits. It doesn't block unpinned jobs behind it. |
| Budget spent when | The prompt is actually submitted. A job that fails *before* submitting (browser down, bad upload) gives its slot back and causes no pause or rest. |
| Restarts | Batches and rests survive a restart (they're on disk). A restart during a batch's last render still rests at least ~10 minutes from its submission. **Queued jobs do not.** On shutdown they fail with "The gateway shut down before this job started", so resubmit those. |

### The job now reports its place in line

`POST /flow/v1/video` and `GET /flow/v1/video/{id}` return three new fields
while `status` is `"queued"`:

```json
{
  "id": "5b0a…",
  "status": "queued",
  "prompt": "Soft light slowly moves across the pear",
  "account": "default-release",
  "queue_position": 1,
  "estimated_start_at": "2026-09-11T12:57:17+00:00",
  "waiting_for": "an account to finish rendering",
  "text": null, "assets": [], "error": null
}
```

- `queue_position` is your 1-based place in line.
- `estimated_start_at` (ISO-8601, UTC) is an estimate. It is based on recent
  render times and the average pause and rest, and it moves as the queue does.
- `waiting_for` is one of:
  - `"its turn"`
  - `"an account to finish rendering"`
  - `"a short pause between videos"`
  - `"the account's rest between batches"`
  - `"no usable Flow account (signed out, or cooling after Google pushed back)"`
    (or the same for a pinned account)
- `account` is null until the job is placed. A pinned job shows its account at
  once.
- `status` goes `queued` → `running` (from the moment an account takes it) →
  `completed` / `failed` / `timed_out`. All three queue fields are null once it
  leaves `queued`.

Verified live: two videos pinned to one account. The first ran, and the second
showed `queued`, position 1, "an account to finish rendering". It started the
moment the first finished, and both completed.

### New: `GET /flow/v1/limits` (API key)

The budget and the queue at a glance:

```json
{
  "per_account": 2,
  "rest_seconds": 600,
  "gap_seconds": [45, 120],
  "usable_accounts": 3,
  "total_per_batch": 6,
  "remaining_now": 3,
  "next_slot_at": null,
  "queued": 1,
  "rendering": ["default-release"],
  "render_seconds_estimate": 102,
  "accounts": [
    {"account": "default-release", "used": 1, "limit": 2, "remaining": 1, "state": "ready", "resting_until": null, "next_slot_at": null, "usable": true},
    {"account": "hnjqmo7s-profile-1", "used": 2, "limit": 2, "remaining": 0, "state": "resting", "resting_until": "2026-09-11T13:20:41+00:00", "next_slot_at": "2026-09-11T13:20:41+00:00", "usable": true}
  ]
}
```

- `remaining_now` is how many videos can start right now.
- `queued` is how many jobs are waiting.
- `rendering` lists the accounts busy right now.
- `accounts[].state`: `ready`, `pausing` (the short pause inside a batch),
  `resting` (after a full batch, until `resting_until`), or `busy`.
- `next_slot_at` is when the next account is free, if none is free now.
- `GET /flow/health` carries the same totals under `video_budget`.

### What the lab should do

1. **Keep submitting with `POST /flow/v1/video`** and polling the job. That's
   all a batch needs now, because the gateway does the pacing.
2. **Poll gently.** Every 15-30 s is plenty. `estimated_start_at` tells you
   roughly when anything will happen, so you can poll less while a job is
   queued.
3. **Set your own deadline from `estimated_start_at`**, not a fixed timeout. A
   queued job can legitimately wait a long time behind a big batch: every
   account rests ~10 minutes after each 2 videos.
4. **Avoid `POST /flow/v1/video/generate` for batches.** It waits in the queue
   too, and answers **504 with the job id** after `FLOW_VIDEO_TIMEOUT` + 30 s
   (930 s by default). The job keeps going; poll the id, and never resubmit.
5. **Alert only on real failures**: `401 signed_out`, `503`, and jobs ending
   `failed`. A long `queued` is normal.

```python
job = client.post("/flow/v1/video", json=body).json()        # always 202 unless 4xx/503
while job["status"] in ("queued", "running"):
    time.sleep(20)
    job = client.get(f"/flow/v1/video/{job['id']}").json()
    if job["status"] == "queued":
        log(f"#{job['queue_position']} waiting for {job['waiting_for']}, ~{job['estimated_start_at']}")
assets = job["assets"] if job["status"] == "completed" else raise_for(job["error"])
```

### Other changes the lab will notice

- **More reliable Flow results.** The gateway now identifies each result by the
  media id Flow itself returns for that submission, instead of guessing from
  the page. Before this, an image request could come back failing with
  "produced video rather than image" because an older tile was mistaken for
  the result. It falls back to the old method on its own (and logs it) if
  Flow's internals change.
- **Unsupported optional settings no longer fail the request.** If an account
  doesn't offer a `duration`, `resolution`, `aspect_ratio`, `output_count` or
  `model` you asked for, the video is made with that account's defaults and
  the job's `text` says what was skipped, e.g. `"... (This Flow account does
  not offer duration=4s, resolution=720p, so its own defaults were used.)"`.
  Image responses carry the same in a new `note` field. Only the output kind
  (image vs video) and, for image-to-video, the Frames mode are still
  required, because without them the result would be wrong.
- **Gemini image-to-video works again.** It used to time out after 10 minutes.
  Now it takes ~2 minutes.
- **Self-healing locks.** A gateway restart, or a reboot, no longer leaves
  ChatGPT or Qwen stuck on "profile locked by another process".
- **No Flow credit caps** are imposed by the gateway. Only the pacing above.
  Credits themselves are Google's, per account (`GET /flow/v1/accounts`).

---

# Part A: fundamentals

## A1. What you are talking to

Every provider behind this gateway is a **consumer web app**:

| Provider | Web app | Driven by |
|---|---|---|
| ChatGPT | chatgpt.com | a headless browser |
| Qwen | chat.qwen.ai | a headless browser |
| Gemini | gemini.google.com | its web protocol, with your browser cookies |
| Flow | labs.google | a headless browser |

Each one runs with a signed-in account on the gateway's machine. None of them is
an official API. That shapes everything else in this guide:

| Fact | Consequence for your code |
|---|---|
| Replies take seconds to minutes. Media takes minutes. | Use long timeouts (A5). Use streaming or async jobs for anything long. |
| Each account does little at once (often one thing). | Limit your own concurrency (A6). Excess requests queue, then get `503 busy`. |
| The web app chooses the underlying model and ignores sampling knobs. | `temperature`, `max_tokens`, `seed` and similar have no effect. Validate outputs yourself. |
| Every request is a real action in a real account. | It appears in that account's history in the web app. It uses that account's quota or credits. Heavy or robotic traffic can get the account challenged. |
| Web apps change without notice. | A provider can break until the wrapper is fixed. The gateway reports that honestly (A8); it never fakes success. |
| The only failure that needs a person is a signed-out account. | Handle `signed_out` separately from everything else (A7). |

## A2. Base URL and authentication

| Where you call from | Base URL |
|---|---|
| The gateway's own machine | `http://127.0.0.1:8000` |
| Anywhere else | `https://<your-hostname>` (the tunnel; see README "Reaching it from another machine") |

Every route except `GET /health` needs the gateway's `WRAPPER_API_KEY`. **How
you send it depends on the route family:**

| Route family | Accepted headers |
|---|---|
| OpenAI-compatible chat (`/<provider>/v1/chat/completions`, `/<provider>/v1/conversations...`) | `Authorization: Bearer <key>` (what OpenAI SDKs send) **or** `X-Api-Key: <key>` |
| Everything else (images, video, music, research, search, accounts, files, health) | `X-Api-Key: <key>` **only** |

**Simplest rule: always send `X-Api-Key`.** It works everywhere. Add
`Authorization: Bearer` too when you use an OpenAI SDK.

Keep the key in a secret store or environment variable, never in source or
logs. A public hostname without a key is refused by `serve.sh`.

## A3. The two kinds of route

| | OpenAI-compatible chat | Provider-specific routes |
|---|---|---|
| Routes | `POST /<provider>/v1/chat/completions`, `/<provider>/v1/conversations...` | Everything else under a prefix |
| Providers | chatgpt | all four, including flow |
| Request/response | OpenAI's format; any OpenAI SDK works | Each route's own JSON (Part B) |
| Error body | `{"error": {message, type, code, param}, "detail", "code"}` | `{"detail": "...", "code"?: "..."}` |
| Streaming | `stream: true` (SSE) | No. Long media work uses async jobs. |

Both families use the same HTTP status codes for the same causes (A7).

## A4. Three ways a request completes

| Style | Routes | How to call it |
|---|---|---|
| **Synchronous** | chat, search, `/v1/generate`, images, music | One request, one response. The connection stays open until done: seconds for text, one to several minutes for images and music. |
| **Streaming** | `chat/completions` with `stream: true` | SSE. Pings arrive every 15s while waiting, then the text in chunks (B1.5). |
| **Async job** | Gemini video and research, Qwen video, Flow video | `POST` returns **202** with a job `id` right away. Poll `GET .../{id}` until `status` is final. |

### The async job pattern (videos, deep research)

```python
import time

import requests

H = {"X-Api-Key": KEY}

job = requests.post(f"{BASE}/gemini/v1/video", headers=H, json={"prompt": "a paper boat on a pond"}).json()
while job["status"] in ("queued", "running"):
    time.sleep(15)                       # poll every 10-30s, never in a tight loop
    job = requests.get(f"{BASE}/gemini/v1/video/{job['id']}", headers=H).json()

if job["status"] == "completed":
    ...                                  # download the assets now (A9)
else:                                    # "failed" or "timed_out"
    raise RuntimeError(job["error"])
```

- `status` goes `queued` → `running` → `completed`, or ends in `failed` or
  `timed_out` with the reason in `error`.
- **Jobs live in the gateway's memory.** A gateway restart loses every job,
  finished or not, and its id then returns `404`. Save what you need as soon
  as a job completes, and treat a `404` on a known id as "lost".
- **Never resubmit a job that is still running.** Every submission spends quota
  or credits, and a video is not free. If you are unsure whether a job exists,
  poll the id you have.
- Flow keeps only a bounded number of finished jobs in memory. Collect results
  promptly.

## A5. Timeouts

| Operation | Can legitimately take |
|---|---|
| Chat reply (ChatGPT, Qwen) | up to 300s (`*_REQUEST_TIMEOUT`) |
| Chat reply (Gemini) | up to 900s (`GEMINI_REQUEST_TIMEOUT`) |
| Waiting for a free slot | up to 300s (`*_MAX_QUEUE_WAIT`) |
| One same-provider fallback attempt | one more of the above |
| Image generation | 1-10 minutes (`CHATGPT_IMAGE_TIMEOUT` is 600s) |
| Music (full-length) | several minutes |
| Video (async) | 2-15 minutes (`VIDEO_GENERATION_TIMEOUT`, `QWEN_VIDEO_TIMEOUT`, `FLOW_VIDEO_TIMEOUT`) |
| Deep research (async) | up to the request's `timeout` (default 900s) |

How to set your client:
- **Synchronous calls:** set a read timeout of at least **600s**, or 900s for
  Gemini. Many HTTP libraries default to 30-60s, which is far too short.
- **Streaming:** 60s between events is enough, because pings arrive every 15s.
- **Polling:** a short timeout (30s) per poll is fine.
- **Through the Cloudflare tunnel, any response slower than ~100s is cut off
  (HTTP 524).** Remote callers should use streaming for chat, and async jobs
  for media. Images and music are synchronous, so remote callers must expect
  524s on them, or call from the gateway's machine.

## A6. Concurrency, quotas and pacing

Every account handles a bounded amount of work at once, and some of it costs
quota or credits.

| Provider | At once, per account | Beyond that | Multi-account? |
|---|---|---|---|
| ChatGPT | 1 reply (`CHATGPT_MAX_CONCURRENT`) | next signed-in account, then queue | yes, one per Firefox profile signed in |
| Qwen | 1 reply (`QWEN_MAX_CONCURRENT`) | queue | no |
| Gemini | 2 requests (`MAX_CONCURRENT_REQUESTS`); video: 1 at a time per account | next account, then queue | yes |
| Flow | videos: 1 rendering at a time, in batches of 2 with a 45-120 s pause, then a ~10 min rest (`FLOW_VIDEOS_PER_BATCH`, `FLOW_VIDEO_REST_SECONDS`); images: not queued | the gateway's queue: the job waits, with `queue_position` and `estimated_start_at` (see "What changed") | yes |

How the gateway picks an account:
- **Chat and search** prefer one "primary" account, which keeps one browser
  warm. They spill onto the next account only when the primary is busy, and
  fall back to another account once if a request fails.
- **Quota-bound routes rotate over accounts:** images everywhere, plus Gemini
  video, music and research, and Flow video. Every rotating response names the
  `account` whose quota it spent.
- **`account`** in a request pins one account (ids from
  `GET /<provider>/v1/accounts`). A pinned account is never swapped, so there
  is no fallback. Use it only when you must spend a specific account.

Guidance:
- **Size your workers to the table**, times the number of accounts. For
  example, 3 ChatGPT accounts means 3 parallel ChatGPT requests. More only
  fills the queue. ChatGPT is 1 per account on purpose: measured live, several
  generations at once on one account make ChatGPT leave some of them hanging.
- The providers are independent, so ChatGPT, Gemini and Qwen work can run side
  by side.
- **Pace bulk work.** Spread it out and add random jitter between requests.
  Bursts and fixed-interval loops look automated, and that is what gets
  accounts challenged or rate-limited.
- **Never use Flow for bulk jobs.** Google challenges
  automation on both. A challenge blocks that account for 15-60 minutes and
  gets worse each time you push through it.
- **Mind the cost.** Images, video and music use the account's quota; Flow
  video uses credits. A retry loop around a quota-bound route spends money.

## A7. Errors and retries

The same causes give the same status everywhere:

| HTTP | `code` | Meaning | What your code should do |
|---|---|---|---|
| 400 / 422 | `null`, `unsupported_content`, `context_length_exceeded` | Your request is wrong | Fix it. Never retry unchanged. |
| 401 | `invalid_api_key` (or `detail: "Invalid API key"`) | Wrong or missing key | Fix your config. |
| **401** | **`signed_out`** | **Every account of that provider is signed out** | **Stop sending to that provider and alert a person.** Someone must sign in to the provider in Firefox on the gateway machine. It then recovers on its own, with no restart. |
| 404 | `model_not_found`, `conversation_not_found`, `not_found` | Unknown model, conversation, account, job or file | Fix the request. A lost job: see A4. |
| 422 | (media routes) | The provider answered but produced no media, e.g. no image for the prompt | Change the prompt. Retrying the same prompt usually fails the same way. |
| 429 | `rate_limited`, `blocked` | Quota exhausted, or the provider is challenging the account | Wait at least `Retry-After` (≥ 60s), then back off exponentially. For `blocked`, a person may need to clear a challenge (B6). |
| 503 | `busy` | All slots stayed full for the queue wait | Retry after `Retry-After`, and lower your concurrency. |
| 503 | `provider_unavailable`, `no_account`, `browser` | Browser restarting, extension disconnected, every account cooling down | Retry after `Retry-After` with backoff. Usually transient. |
| 504 | `timeout` | Did not finish in time | Retry once. Flow's `/video/generate` 504 carries a job id: poll it instead of resubmitting. |
| 502 | `upstream_error` | The provider answered with something unexpected | Retry once, then report it. |

Every error message keeps the provider's own words and, where there is one, the
fix. Log it.

### What the gateway already did before you saw an error

- **Same-provider fallback:** a failed chat or search request was already
  retried on another account. A signed-out account was skipped. A dead browser
  was relaunched. A stalled ChatGPT reply was abandoned and retried.
- **Cooling:** an account the provider rejected with "unusual activity" or 403
  is benched for ~45 minutes (`*_COOLDOWN_SECONDS`) and never retried into
  the wall.
- **Never another provider.** If you want failover from, say, ChatGPT to Gemini,
  build it in your code, and only for the retryable codes above.

### Recommended retry policy

```python
import random
import time

RETRYABLE = {"busy", "provider_unavailable", "no_account", "browser", "timeout",
             "upstream_error", "rate_limited", "blocked"}

def call(send, attempts=4):
    """send() returns a requests/httpx response."""
    for attempt in range(attempts):
        response = send()
        if response.status_code < 400:
            return response
        body = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
        code = body.get("code") or (body.get("error") or {}).get("code")
        if response.status_code == 401 and code == "signed_out":
            raise SignedOut(body)                          # alert a person; never loop
        if code not in RETRYABLE and response.status_code not in (502, 503, 504):
            raise RequestFailed(body)                      # 4xx: the request is wrong
        if attempt == attempts - 1:
            raise RequestFailed(body)
        wait = max(float(response.headers.get("retry-after", 0) or 0), 5 * 2 ** attempt)
        if code in ("rate_limited", "blocked"):
            wait = max(wait, 60)
        time.sleep(wait * random.uniform(1.0, 1.3))
```

**Do not wrap quota-bound media routes in blind retries.** A 504 on an image
may still have spent quota. Retry media at most once, and only for `busy` or
`provider_unavailable`.

## A8. Health and readiness

| Endpoint | Auth | What it tells you |
|---|---|---|
| `GET /health` | none | The gateway is up. `providers` shows each chat provider as of the last keep-alive round (every ~4 min): `ready`, `signed_out`, `detail`, per-account state. Cheap. |
| `GET /<provider>/health` | key | That provider's own live check, which can take seconds. Returns 200 when ready and 503 with the reason when not. |
| `GET /<provider>/v1/accounts` | key | Every account: `ready`, `cooling`, `detail`, and Flow's credit balances. |

- Before routing work to a provider, read `GET /health` (cache it for about a
  minute).
- **Alert on `signed_out: true`.** That is the one state that needs a person.
- Don't poll `/<provider>/health` in a loop. It does real work.
- The gateway keeps sessions warm on its own and never sends messages to do it,
  so **never send "keep-alive" prompts yourself.** They cost quota and add to the
  account's history.

## A9. Files and media

Generated media is saved on the gateway and served by the provider that made it:

```
GET /<provider>/files/<name>        (X-Api-Key required)
```

- A media response gives URLs such as `/chatgpt/files/3f2a….png`. Relative
  URLs belong to the gateway: prefix them with your base URL, and send the key.
- A URL starting with `https://` (some Gemini images) is a Google-hosted link.
  Fetch it without the gateway key, and expect it to expire.
- **Download what you need promptly and store it yourself.** Files sit in the
  gateway's `var/output/`, which is not a durable store and may be cleaned.
- **Chaining:** image-to-video routes take `image` as a `/files/<name>`
  reference, an `http(s)` URL, or base64 (`data:` prefix optional). All
  providers share one output folder by default (`OUTPUT_DIR`), so an image made
  by any provider can be passed straight into Gemini, Qwen or Flow video.
- Don't trust the file extension blindly. Check the bytes if you need a format.

## A10. Security and privacy

- Treat the gateway key like a password: it can spend every account's quota.
- Prompts and replies pass through **real personal accounts** and are stored in
  those accounts' web history (and, with `conversation_id`, in the gateway's
  SQLite file). Don't send data those accounts shouldn't hold.
- The gateway enables CORS for browsers. Never ship the key inside browser
  JavaScript or a mobile app: call the gateway from your backend.

## A10. The operator surface: `/admin/sessions/*`

For the application that *runs* the gateway (the home lab's dashboard), not
for a generation client. Same `X-Api-Key`.

| Route | What |
|---|---|
| `GET /admin/sessions/accounts` | Every browser provider's accounts as its pool sees them (`ready`, `signed_out`, `cooling`, `suspended`, `detail`, `source_dir`, `runtime_dir`), plus `imported` profiles not yet loaded by any pool and `restart_required`. Starts no browser. |
| `POST /admin/sessions/import` | Body: a session bundle (`application/gzip`, ≤ 64 MB; format in `core/bundle.py`). Merges into `FIREFOX_PROFILE_ROOTS[0]`; answers `{profiles: [{id, providers, action}], restart_required}`. When `restart_required` the gateway exits a second later so its supervisor restarts it — queued Flow videos fail "shut down before this job started" and should be resubmitted. `?replace_all=true` also removes profiles the bundle does not name. |
| `POST /admin/sessions` | `{provider, account, target: "source" \| "runtime"}` → **201** with the session, its `token` and `vnc_path`; **409** while another is open; **503** when the display cannot start. `runtime` suspends the account in its pool (a request naming it gets **503 busy**) until the session ends. |
| `GET /admin/sessions/current` | The open session with its token, for a client resuming after a reload. |
| `POST /admin/sessions/{id}/extend` | +15 min, capped at an hour from the start. |
| `POST /admin/sessions/{id}/finish` | Closes Firefox cleanly, takes the display down, resumes the account; answers `signed_in` (`source`: from the profile's cookies; `runtime`: `null`), `providers` and `restart_required`. |
| `WS /admin/sessions/{id}/vnc?token=` | Raw RFB bytes to the display's VNC server, binary frames, `X-Api-Key` **and** the session token. Closes `4403` for a bad token or key, `4503` when the VNC server is not up. |

A session ends on its own when it expires or its browser window is closed.
One at a time.

---

# Part B: per-provider reference

## B1. Chat: the OpenAI-compatible endpoints

Each chat provider is its own OpenAI API. Choose the provider by choosing the
base URL.

| Provider | OpenAI `base_url` | `model` |
|---|---|---|
| Antigravity | `<BASE>/antigravity/v1` | required; one of `GET /antigravity/v1/models` (see B7) |
| ChatGPT | `<BASE>/chatgpt/v1` | optional, only reported back (the web app picks) |

There is no endpoint that picks a provider by model name. **Gemini and Qwen no
longer have chat completion** (removed 2026-09-18): `/gemini/v1/chat/completions`
and `/qwen/v1/chat/completions` answer 404. Their media and search routes (B3,
B4) are unchanged. For Gemini-family text, use Antigravity (B7).

B1.1–B1.5 describe the gateway's translation layer (ChatGPT).
Antigravity's chat is the wrapper's own native route with a richer request
shape; B7 documents the differences.

### B1.1 Quick start

```python
import os
from openai import OpenAI

def provider(slug: str) -> OpenAI:
    key = os.environ["WRAPPER_API_KEY"]
    return OpenAI(
        base_url=f"http://127.0.0.1:8000/{slug}/v1",
        api_key=key,
        default_headers={"X-Api-Key": key},
        timeout=900,
        max_retries=0,            # use the policy in A7 instead
    )

antigravity = provider("antigravity")
reply = antigravity.chat.completions.create(
    model="antigravity-gemini-3.5-flash",
    messages=[{"role": "user", "content": "Explain DNS in two sentences."}],
)
print(reply.choices[0].message.content, reply.model_extra["account"])
```

```ts
import OpenAI from "openai";
const chatgpt = new OpenAI({
  baseURL: "http://127.0.0.1:8000/chatgpt/v1",
  apiKey: process.env.WRAPPER_API_KEY,
  timeout: 900_000,
  maxRetries: 0,
});
```

```bash
curl -s http://127.0.0.1:8000/chatgpt/v1/chat/completions \
  -H "X-Api-Key: $WRAPPER_API_KEY" -H "Content-Type: application/json" \
  -d '{"messages": [{"role": "user", "content": "Say hello"}]}'
```

LangChain, LlamaIndex, Open WebUI, LiteLLM and Continue work the same way:
configure one OpenAI-compatible connection per provider.

### B1.2 Routes under every chat prefix

| Route | Purpose |
|---|---|
| `POST /<p>/v1/chat/completions` | Chat completion, plain or `stream: true`. |
| `POST /<p>/v1/conversations` | Create a stored conversation: `{system?, title?, model?}`. |
| `GET /<p>/v1/conversations?limit=20&after=<id>` | List this provider's conversations, newest first. |
| `GET /<p>/v1/conversations/{id}` | One conversation with every message. |
| `PATCH /<p>/v1/conversations/{id}` | Change `title`, `system` or `model`. |
| `DELETE /<p>/v1/conversations/{id}` | Delete it. |
| `GET /<p>/v1/models` | ChatGPT: the account's real model list. |

### B1.3 Request fields

**Honoured:**
- `messages`: string content, or OpenAI `text` parts. `image_url` and other
  non-text parts are refused with `400 unsupported_content`.
- `stream`, `stream_options.include_usage`.
- `n`: must be 1.
- `model`: Gemini only.

**Extensions** (send them via `extra_body` in the SDKs):

| Field | Providers | What it does |
|---|---|---|
| `conversation_id` | all | Use server-side history (B1.4). |
| `web_search` | ChatGPT, Qwen | Answer from current web sources, with `links`. |
| `image` | ChatGPT, Qwen | Generate an image in the chat. For images, prefer the dedicated routes in B2/B3. |
| `account` | ChatGPT, Gemini | Pin one account. This turns off the fallback. |

Sending `web_search` or `image` to a provider without that switch returns
`400`.

**Accepted and ignored:** `temperature`, `top_p`, `max_tokens`,
`max_completion_tokens`, `stop`, `seed`, `user`, `tools`, `response_format`.
- There is no tool calling.
- For JSON output, ask for it in the prompt and validate what comes back.

**Context budget** (characters of the flattened prompt): ChatGPT and Qwen 32k,
Gemini 100k. Over budget, stored history is trimmed oldest-first.
A single message over budget returns `400 context_length_exceeded`.

### B1.4 Response fields, and conversations

A standard `chat.completion`, plus these extensions:

| Field | What it holds |
|---|---|
| `provider` | Which wrapper answered. |
| `account` | Which account answered. |
| `conversation_id` | The conversation used, if any. |
| `history_truncated` | Old turns left out of the prompt to fit. |
| `links` | Citations: `{text, href}`. |
| `images` | `{url, revised_prompt}`; relative URLs follow A9. |

`usage` is an **estimate** (about 4 characters per token, `usage.estimated:
true`). Do not bill from it.

**Stateless vs server-side history:**
- **Stateless:** send the full history every time, exactly like OpenAI. Best
  if you already store history.
- **Server-side:** create a conversation, pass `conversation_id`, and send
  **only the new message** each turn:

```python
conv = gemini.post("/conversations", body={"system": "You are terse."}, cast_to=dict)
gemini.chat.completions.create(model="gemini-flash",
    messages=[{"role": "user", "content": "My name is Asha."}],
    extra_body={"conversation_id": conv["id"]})
```

How server-side history behaves:
- A conversation belongs to the provider it was created under. Elsewhere it
  returns `404`.
- Resending the full history is recognised and not stored twice. Sending
  nothing new returns `400`.
- **All or nothing:** a failed request stores nothing, so retrying never
  duplicates a turn.
- **One request at a time per conversation:** they are served in order. Use
  separate conversations for parallel work.
- If you disconnect mid-request, the reply is still stored. Read it back with
  `GET .../conversations/{id}` rather than asking again.
- The history travels in the prompt on every turn. Very long conversations get
  slower and are trimmed. Summarise old context into `system` with `PATCH`.
- Conversations survive gateway restarts (SQLite). Delete ones you're done
  with.

### B1.5 Streaming

`stream: true` returns standard OpenAI SSE, with these differences:
- **The text arrives when the reply is complete**, in ~200-character chunks.
  The web apps can't be read token by token.
- **`: ping` comments arrive every 15s while waiting.** SDKs ignore them. They
  keep tunnels and proxies from dropping long replies.
- **Errors before streaming starts** get a normal status code.
- **Errors after it starts** arrive as `data: {"error": {...}}`, then
  `data: [DONE]`. SDKs raise `APIError` for them.
- The final chunk carries `finish_reason: "stop"` plus `provider`, `account`,
  `conversation_id`, `links` and `images`.

## B2. ChatGPT: `/chatgpt/...`

| Route | Body | Returns | Notes |
|---|---|---|---|
| `POST /chatgpt/v1/chat/completions` | B1 | B1 | Text, plus `web_search` and `image`. |
| `POST /chatgpt/v1/images/generations` | `{prompt, account?}` | `{model, created, data: [{url, revised_prompt}], account}` | **Rotates accounts.** `n`, `size` and `quality` are accepted but ignored: one image per call, at the size ChatGPT picks. Takes 1-10 min. `422` if ChatGPT answered with text instead of an image. |
| `POST /chatgpt/v1/search` | `{query, account?}` | `{query, answer, links: [{text, href}]}` | Web-sourced answer with unwrapped citation URLs. |
| `GET /chatgpt/v1/models` | | `{object: "list", data: [...]}` | The account's real model list. Information only: you can't choose one. |
| `GET /chatgpt/v1/accounts` | | accounts with `ready`, `cooling`, `detail` | Also names the `primary`. |
| `GET /chatgpt/files/<name>` | | the file | Generated images. |

Consumer notes:
- One reply per account at a time (A6). With N accounts signed in, run up to N
  in parallel.
- A reply that shows no text for 45s is abandoned and retried automatically.
  On a timeout, the error message names a screenshot saved on the gateway,
  useful when reporting a problem.
- Free-plan accounts have lower limits. Heavy use hits `429` or stalls sooner.

## B3. Qwen: `/qwen/...`

| Route | Body | Returns | Notes |
|---|---|---|---|
| `POST /qwen/v1/images/generations` | `{prompt}` | `{model, created, data: [{url}]}` | `n`, `size` and `quality` are ignored. `422` if no image came back. |
| `POST /qwen/v1/video` | `{prompt, image?}` | **202** job `{id, status, prompt, text, assets, error}` | Wan video, a few minutes. `image` animates a picture (A9). |
| `GET /qwen/v1/video/{id}` | | the job | Finished clips are in `assets`. |
| `POST /qwen/v1/search` | `{query}` | `{query, answer, links}` | |
| `GET /qwen/files/<name>` | | the file | |

Consumer notes:
- **One account, one reply at a time.** Everything else queues, so Qwen is the
  slowest place for parallel work.
- Replies have Qwen's "thinking" preamble removed. You get the answer only.
- No `account` field: there is one Qwen session (the first Firefox profile
  signed in to Qwen).

## B4. Gemini: `/gemini/...`

| Route | Body | Returns | Notes |
|---|---|---|---|
| `POST /gemini/v1/generate` | `{prompt, model?, account?}` | `{text, model, thoughts, metadata, assets, account}` | Native text call. `thoughts` holds the model's reasoning when there is any. |
| `POST /gemini/v1/image` | `{prompt, model? (default pro), account?}` | same as generate; images in `assets` (`kind: "image"`) | **Rotates accounts.** `422` if Gemini replied without an image. |
| `POST /gemini/v1/music` | `{prompt, model?, account?, download_type: audio\|video\|both, pro: true}` | same; `assets` of kind `audio` / `video` | `pro: true` makes a ~2 min track and can take several minutes; `false` makes a ~30s clip. Rotates. |
| `POST /gemini/v1/video` | `{prompt, image?, account?}` | **202** job `{id, status, result, error, account}` | Veo. One video at a time per account. Poll it. |
| `GET /gemini/v1/video/{id}` | | the job | Clips are in `result.assets`. |
| `POST /gemini/v1/research` | `{prompt, model?, account?, poll_interval: 10, timeout: 900}` | **202** job `{id, status, title, eta, report, sources, error}` | Deep Research. `report` is the full write-up; `sources` lists the citations. |
| `GET /gemini/v1/research/{id}` | | the job | |
| `GET /gemini/v1/models` | | `[{name, display_name, description, available, aliases}]` | **Not** OpenAI-shaped: Gemini's own list format, kept for existing callers. |
| `GET /gemini/v1/accounts` | | accounts, plus the `rotates` routes and the `primary` | |
| `GET /gemini/files/<path>` | | the file | Music, video, saved images. |

Consumer notes:
- Gemini is the **fastest and most parallel** provider: 2 requests per
  account, across every signed-in Google account.
- Text prefers the primary account. Media rotates, and every media response
  names its `account`.
- A dropped connection can make one request wait up to ~10 minutes while
  Gemini's library tries to recover, before the fallback runs. Keep Gemini
  timeouts at 900s, or stream.
- Replies can occasionally contain code-execution artefacts (for example
  ```` ```python?code_reference ```` blocks) when Gemini decides to compute
  something. Clean or reject them if you need plain text.

## B5. Flow (Veo / images, labs.google): `/flow/...`

Flow has no chat. It is video and images, paid in **credits**.

| Route | Body | Returns | Notes |
|---|---|---|---|
| `GET /flow/v1/options?account=` | | `{account, video: {...}, image: {...}}` | The settings this account's composer offers right now: durations, resolutions, aspect ratios, output counts, models. **Read it before choosing values.** |
| `GET /flow/v1/limits` | | `{per_account, rest_seconds, gap_seconds, usable_accounts, total_per_batch, remaining_now, next_slot_at, queued, rendering, render_seconds_estimate, accounts}` | The video budget and the queue. |
| `POST /flow/v1/video` | `{prompt, mode?, image?, duration?, model?, resolution?, aspect_ratio?, output_count?, account?}` | **202** job `{id, status, prompt, account, text, assets, error, queue_position, estimated_start_at, waiting_for}` | Always accepted and queued. Poll it. **503** only if no account could ever run it. |
| `POST /flow/v1/video/generate` | same | the finished job | Waits in the queue and for the render. On a timeout, **504 with the job id**: poll it; never resubmit. Not for batches. |
| `GET /flow/v1/video/{id}` | | the job | |
| `POST /flow/v1/images/generations` | `{prompt, aspect_ratio?, output_count?, account?}` | `{model, created, data, note}` | Rotates accounts. Not budgeted. `note` names any setting the account could not apply. |
| `GET /flow/v1/accounts` | | `{accounts, total_credits, credits_complete}` | Balances. `credits_complete: false` means one balance couldn't be read, so `total_credits` is a lower bound. |
| `GET /flow/files/<name>` | | the file | |

Consumer notes:
- **Every submission spends credits.** Always set `output_count` explicitly.
  Left unset, the project keeps its last setting, and one request can silently
  cost several generations. Check `/flow/v1/accounts` before bulk work.
- **`mode`:** `direct` (the default) submits straight to the renderer. `agent`
  uses Flow's own creative agent, which decides what to make. Use `direct`
  unless you want that.
- **Settings outrank wording.** Take `duration`, `aspect_ratio`,
  `resolution` and `model` from `/flow/v1/options`. A value the chosen account
  doesn't offer is skipped: the video is made with that account's default, and
  the job's `text` (or the image's `note`) says so. Accounts differ; one may
  have no duration control at all.
- **Pacing is the gateway's job now.** Google blocks a browser profile at about
  14 submissions in 10 minutes. The queue (one render per account at a time,
  batches of 2 with a random pause, then a ~10 min rest) keeps every account
  far below that.
  Extra videos wait, with a place in line and an estimated start (see "What
  changed"). If Google does push back, that account is benched for ~45
  minutes, drops out of `usable_accounts`, and its queued work moves to the
  other accounts. Never retry a rejection yourself.
- **A rejection is read off the grid, not waited out (2026-09-12).** Google
  can flag a profile *after* the prompt is accepted: the generation then
  shows as a "Failed — We noticed some unusual activity" tile and nothing
  else changes — no RPC error, no toast, the status poll goes on. The
  gateway used to notice only at its own timeout, a quarter of an hour
  later, and report `timed_out` with the account still `usable`, so the next
  job went to the same profile. It now watches for a new failed tile every
  poll and fails the job within seconds with Flow's own sentence in `error`
  (`Flow failed the generation: Failed We noticed some unusual activity…`),
  which is what benches the account. A job that ends `failed` or
  `timed_out` naming an `account` is worth one resubmission — unpinned, or
  pinned to another account from `/v1/limits` — before you give up on it.
- The gateway checks the output's real type. A "video" request that produced
  an image fails the job, rather than returning the wrong thing.

## B6. Antigravity (Gemini 3.x, Claude 4.6, GPT-OSS): `/antigravity/...`

Not a browser. Google's Antigravity agent backend is reached with a personal
Google account's OAuth token, over the exact protocol the agy CLI speaks. Text
streams token by token; images, function tools, Google Search grounding and a
reasoning-effort switch all work.

**Who answers a request** is decided per call, in this order:

| Header | Meaning |
|---|---|
| `x-antigravity-access-token: <Google access token>` | Bring your own account. Nothing is stored on the gateway. Add `x-antigravity-refresh-token: <refresh\|projectId\|managedProjectId>` if the gateway should renew it itself. This is what the home lab's credential vault does. |
| `x-antigravity-account-id: <id>` | One of the gateway's stored accounts (`GET /antigravity/v1/accounts`). |
| *(neither)* | The stored default account. With none stored: `401 signed_out`. |

Every response carries `x-antigravity-account-id` naming who answered.

### Signing in a stored account

| Route | Body | Returns |
|---|---|---|
| `POST /antigravity/auth/login` | `{project_id?, open_browser?}` | **202** `{id, status: "pending", authorization_url, expires_at}` |
| `GET /antigravity/auth/login/{id}` | | `{status: pending\|success\|failed, account_id?, email?, error?}` |
| `POST /antigravity/auth/callback` | `{callback_url}` | the login, completed from a pasted redirect URL |

Open `authorization_url`, consent, and Google redirects to
`http://localhost:51121/oauth-callback` — a port fixed by the OAuth client, which
the gateway listens on while a login is pending (10 minutes). If the browser is
not on the gateway's machine, copy the redirect URL from the address bar into
`POST /auth/callback`. Accounts persist in `var/antigravity/` (0600); the id is
stable across token refreshes.

| Route | Purpose |
|---|---|
| `GET /antigravity/v1/accounts` | `{data: [{id, email, label, enabled, is_default, ...}]}` |
| `GET /antigravity/v1/accounts/readiness` | Each enabled account's quota, or why it cannot answer; `recommended_account_id`. |
| `PATCH /antigravity/v1/accounts/{id}` | `{enabled?, is_default?}` |
| `DELETE /antigravity/v1/accounts/{id}` | |
| `GET /antigravity/v1/quota` | The selected account's quota windows (`{account_id, project, summary: {groups: [{buckets: [{bucketId, window, resetTime, remainingFraction}]}]}}`). |

### Chat

`POST /antigravity/v1/chat/completions` — OpenAI shape, plus:

| Field | Meaning |
|---|---|
| `model` | Required. `GET /v1/models` lists nine: `antigravity-gemini-3.8-flash`, `-3.7-flash`, `-3.6-flash`, `-3.5-flash`, `antigravity-gemini-3.1-pro`, `antigravity-claude-sonnet-4-6-thinking`, `antigravity-claude-opus-4-6-thinking`, `antigravity-gemini-3.1-flash-image`, `antigravity-gpt-oss-120b-medium`. Tier suffixes (`gemini-3.5-flash-high`) also resolve. `effective_model` in the reply is the wire id. |
| `messages[].content` | String or parts. `image_url` parts accept `data:` URLs, `/files/...` / `/antigravity/files/...` references (from `/v1/media` or a generated image), or public http(s) links. |
| `web_search: true` | Google Search grounding (Gemini models). Cannot be combined with `tools` → `400 invalid_tool_combination`. |
| `reasoning_effort` | `low` / `medium` / `high`; each model's `reasoning_efforts` says what it takes (Claude: `medium` only) → `400 unsupported_reasoning_effort`. |
| `tools`, `tool_choice` | OpenAI function tools; replies carry `tool_calls`, `finish_reason: "tool_calls"`. |
| `stream: true` | Real SSE: `chat.completion.chunk` deltas as the model writes, then `data: [DONE]`. An upstream failure mid-stream arrives as a `{"error": ...}` event before `[DONE]`. |
| `conversation_id` | Prepend that stored conversation's turns and save the exchange into it. |
| `user` | Session key; one value per conversation keeps one Antigravity trajectory. |

Replies add `provider: "antigravity"`, `account`, `effective_model`, and for
the image model `images: [{url, mime_type}]` (also linked from `content`).

Errors: `401 signed_out` (no credential, or the refresh token is dead — reconnect),
`403 account_access_denied` (Google refuses this account), `403 account_unavailable`
(disabled / ineligible / needs verification), `429 rate_limited` with `Retry-After`
(the account is cooling down after an upstream 429), `504 account_request_timeout`,
`5xx antigravity_<status>` (upstream, with its message). One account handles one
request at a time; **there is no automatic rotation** — pick another account
yourself.

### Conversations

Same shape as B1.4 with two extras: `POST /v1/conversations` takes `{model,
account_id?, title?}` and pins both once the first message is in;
`POST /v1/conversations/{id}/messages` (`{content, web_search?, reasoning_effort?,
tools?}`) streams the reply; `POST .../regenerate` redoes the last assistant turn;
`POST .../messages/{message_id}/resend` edits a user turn and drops everything
after it; `POST .../tools/{tool_call_id}/result` (`{name, result}`) answers a
pending tool call and continues.

### Attachments and files

| Route | Body | Returns |
|---|---|---|
| `POST /antigravity/v1/media` | `{name, data_url}` | **201** `{id, url: "/files/media/<id>.png", mime_type, size}` — PNG/JPEG/GIF/WebP by magic bytes, ≤ `ANTIGRAVITY_IMAGE_MAX_BYTES`. |
| `POST /antigravity/v1/media/remote` | `{url}` | **201** the same, fetched from a **public** http(s) host (private / loopback hosts are refused). |
| `GET /antigravity/v1/media/{id}` | | the image |
| `GET /antigravity/files/<path>` | | anything the wrapper produced |

### Scene videos

`POST /antigravity/v1/videos` renders typed text cards to an mp4 through
Remotion — deterministic, not AI video.

| Route | Body | Returns |
|---|---|---|
| `POST /antigravity/v1/videos` | `{title, format: landscape\|portrait\|square (or width/height), scenes: [{heading ≤100, body ≤400, accent: "#rrggbb", durationSeconds: 1–10}] × 1–8, total ≤ 60 s}` | **202** `{id, status: queued, progress, spec}` |
| `GET /antigravity/v1/videos/{id}` | | `{status: queued\|rendering\|completed\|failed\|canceled, progress, output_url, error}` |
| `DELETE /antigravity/v1/videos/{id}` | | cancels |
| `GET /antigravity/v1/videos/{id}/file` | | `video/mp4` (also at `output_url`, a `/files/videos/...` path) |

Rendering needs Node and `npm install` in the gateway's `server/` directory;
`GET /antigravity/health` → `video.available` says whether it is there, and
`POST /v1/videos` answers `400` naming the reason when it is not.

---

# Part C: before you ship

## C1. Checklist

**Connection and auth**
- [ ] Base URL is configurable. Remote callers use the tunnel hostname.
- [ ] The key comes from a secret store and is sent as `X-Api-Key`, plus
      `Authorization: Bearer` with OpenAI SDKs.
- [ ] The key is never in front-end code, logs or error reports.

**Timeouts and long work**
- [ ] Synchronous read timeout ≥ 600s (Gemini 900s), or streaming for chat.
- [ ] Videos and research use the async job pattern, poll every 10-30s, and
      save results as soon as they complete.
- [ ] Your code handles a job id that returns 404 (gateway restarted): the job
      is lost, and you decide whether to resubmit.
- [ ] Through the tunnel: long chat is streamed, and media calls tolerate 524
      or run locally.

**Errors and retries**
- [ ] `401 signed_out` alerts a person and stops traffic to that provider.
- [ ] `429`/`503` honour `Retry-After`, with exponential backoff and jitter.
- [ ] 4xx errors are never retried unchanged.
- [ ] Media routes are retried at most once, and never on 504 without checking
      for a job id.
- [ ] SDK auto-retries are off (`max_retries=0`); you use the policy in A7.
- [ ] Error messages are logged in full: they name the account and the fix.

**Throughput and cost**
- [ ] Worker counts per provider respect A6.
- [ ] Bulk work is paced and jittered. No bursts, no fixed-interval loops.
- [ ] No bulk work on Flow.
- [ ] Flow requests set `output_count` explicitly, and credits are checked
      before batches.
- [ ] Flow video jobs are polled gently (every 15-30 s), with a deadline taken
      from `estimated_start_at` rather than a fixed timeout. A long `queued` is
      not a failure.
- [ ] No "keep-alive" prompts from your side.

**Correctness**
- [ ] Nothing relies on `temperature`, `max_tokens`, tool calling or a specific
      model version.
- [ ] Structured output is validated, and a reply that fails validation is
      handled.
- [ ] `usage` is treated as an estimate.
- [ ] Generated files are downloaded with the key and stored on your side.
- [ ] Server-side conversations: send only the new message, one request at a
      time per conversation, and delete finished ones.

**Operations**
- [ ] `GET /health` is watched: alert on `signed_out`, and route around
      `ready: false`.
- [ ] You know which accounts back each provider (`/<provider>/v1/accounts`),
      and that everything you send appears in those accounts' history.

## C2. Known limitations

- **Unofficial.** Each provider can change its web app and break a wrapper
  until it is fixed. Health checks and errors say so; they never fake success.
- **No image or file inputs to chat, no tool calling, no logprobs, no
  embeddings, no token-level streaming.**
- **Async jobs are held in memory** and do not survive
  a gateway restart, and queued Flow videos fail on shutdown, so resubmit
  them. Server-side conversations survive, and so does the Flow video budget.
- **Throughput is small.** It is bounded by accounts, not by hardware. Add
  accounts (sign in to more Firefox profiles) to scale ChatGPT, Gemini and Flow.
  Each Flow account adds about 7 videos/hour (2 per batch, then a ~10 min rest).
- **Nothing automated gets past a CAPTCHA, a Cloudflare challenge or an
  exhausted quota.** You get a `429`/`503` naming the cause and the fix.
