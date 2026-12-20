# Nova Browser — the gateway's browser

The gateway drives Flow, YouTube Studio, Business Suite, ChatGPT, Qwen, TikTok
Ads and the Gemini app through a browser. **Nova Browser** replaces Playwright's
patched Firefox for all of them: Debian's stock `firefox-esr` (the build Google
accepts), branded, locked down and stripped, and driven by the gateway's own
WebDriver BiDi client (`gateway/src/core/nova_browser/`). BiDi is built into every Firefox, so
there is no patched browser and no Node driver process.

## The only browser

Since 2026-10-31 every wrapper opens its browser through
`core/nova_browser/launcher.open_context`, and Playwright is gone from the
code, `pyproject.toml` and the image, along with `greenlet`, `pyee`, its 307 MB
Firefox and its system libraries. Also gone: the `*_BROWSER_ENGINE` settings
(Chromium and Chrome), Flow's `FLOW_NATURAL_BROWSER` / `FLOW_FIXED_IDENTITY`
disguise (Nova is the stock build), the user-agent override, and the two
recording scripts the dev tool replaces.

## One browser, one jar per account

By default (`NOVA_BROWSER_GROUPING=one`) the whole gateway runs **one** Firefox.
Each account is a BiDi *user context* inside it: its own cookie jar, storage and
cache, which no other account can read. Each account's page is its own window,
because a background tab is hidden (no `requestAnimationFrame`, throttled
timers) and a page can tell. `NOVA_BROWSER_GROUPING=platform` runs one browser
per wrapper, so a crash takes only that platform.

The process runs on a throwaway profile in `/dev/shm`. An account's login lives
in **its own directory** as `nova-session.json`. That file is saved 3 s after
every page load, every 5 minutes and on close, session cookies included, and is
restored before the wrapper's own cookies. A browser killed outright comes back
signed in (`test_a_killed_browser_comes_back_signed_in`).

**An account Playwright signed in stays signed in.** A profile with no
`nova-session.json` yet is read once from its old `cookies.sqlite` (with the
write-ahead log, expiries kept): every account already on a server carries its
login, its rotated Google session and any Cloudflare clearance across the
switch, with no sign-in (`session_store.legacy`). Every wrapper keeps the
directory its Playwright profile used. The locale is one browser-wide pref, so
every wrapper defaults to `en-US`; a wrapper that named none got a Firefox of
its own.

## Not crashing, and surviving when it does

- Each account has its own content process. Killing one leaves every other
  account untouched (`test_a_crashed_page_heals_and_spares_the_other_accounts`).
- A crashed page heals itself: any wait or action that finds `about:tabcrashed`
  reloads the page and carries on, inside the same timeout.
- A dead browser closes every context, as Playwright did, so
  `ManagedBrowser` relaunches.
- Soak test, 2026-10-31: 6 accounts on 2 cores, 2,400 rounds of
  navigate/click/fill/wait/evaluate/read-a-body. 2,400 of 2,400 passed, and
  no asyncio-task or file-descriptor leak. With a page process SIGKILLed every
  15 s, 1,796 of 1,800 passed: the failures were rounds whose state the crash
  destroyed, which a wrapper retries.

**Response bodies are expensive in Firefox.** A collector keeps a copy of every
response it covers in the page's process until the collector goes away. A page
grew from 38 MB to 382 MB over 600 loads. So a page collects only while a
`response` listener is attached, in 30 s windows, and stops when the last one is
removed. Wrappers attach a listener around an operation and remove it after.
Keep it that way.

## Measured (desktop, Firefox 153/154, two cores)

| | Playwright | Nova |
|---|---|---|
| 4 accounts, Wikipedia → YouTube → GitHub in parallel | 48.0 s, 654 MB/account | 20.5 s, 360 MB/account |
| Idle CPU, 2 accounts on YouTube + GitHub | — | 14.3 % → 8.4 % of a core (30 fps, throttling) |
| Repeat visits with the disk + bytecode cache (`NOVA_BROWSER_CACHE_DIR`) | — | 14 % faster, 15 % less CPU |
| In the gateway container (2 CPUs, 5 GB): 4 accounts incl. Flow | — | 2.1 s to start, 7.7 s to load, 1.4 GB cgroup total |
| Install on disk | 302 MB (+ Node driver + system libs) | 251 MB |

In the gateway container capped at **1 CPU / 5 GB** (2026-10-31, one account):

| Task | Time | CPU | Avg cores |
|---|---|---|---|
| Idle, browser open | — | — | 0.00–0.04 |
| ChatGPT chat, cold / warm page | 15 s / 12 s | 13.6 / 4.0 s | 0.89 / 0.34 |
| ChatGPT image | 70 s | 44 s | 0.63 |
| Qwen search, cold / warm page | 33 s / 20 s | 15.6 / 8.2 s | 0.47 / 0.42 |
| Qwen image | 99 s | 13 s | 0.13 |
| Flow image | 75 s | 50 s | 0.66 |
| Flow video, Omni 10 s | 95 s | 55 s | 0.58 |
| Gemini music (track) | 283 s | 120 s | 0.42 |
| YouTube upload, private, then deleted | 80 s | 25 s | 0.32 |

Peak memory for the whole container stayed under 2.3 GB.

The floor: any real engine costs ~350–400 MB before its first page, and a
heavy web app (Flow, Studio) is ~300 MB of its own JavaScript. Less than that
means no browser at all: plain HTTP with the saved cookies.

## What is stripped, what is not

`gateway/nova-browser/install.py` runs at image build:
- **Brand:** "Nova Browser" and the orb icon, in the display strings only. The
  application name, version and user agent stay Firefox's.
- **Lock:** `policies.json` turns off updates, telemetry, extensions, bookmarks,
  the password manager, the new-tab page and studies.
- **Strip:** removes the crash reporter, dictionaries, the local-ML runtime and
  the system add-ons except web compatibility.

Prefs (`prefs.py`) switch off what remains at runtime.

## The dev tool — for an agent first

`/admin/nova/*` on the gateway (the gateway API key):

```
GET  /admin/nova                          browsers, accounts, pages, memory — start here
GET  /admin/nova/pages/{page}/snapshot    the page as text; controls tagged [ref=eN]
POST /admin/nova/pages/{page}/act         {"do":"click","ref":"e12"} · fill · press · goto · eval · wait · text
GET  /admin/nova/pages/{page}/screenshot
POST /admin/nova/accounts/{label}/watch   then …/network, …/console, …/har
GET  /admin/nova/changes                  endpoints a provider added, reshaped or broke (NOVA_NETWATCH=flow,…)
POST /admin/nova/trim
GET  /admin/nova/ui                       the same as a page
```

`{page}` is a page id or an account label. Refs live in Nova's sandbox, never in
the DOM, so a site cannot tell it was read. This is how ChatGPT's 2026-10
redesign was found and fixed in minutes: the composer became
`#pending-home-input` and then a ProseMirror editor, and the send button lost
its `data-testid`. That bug broke Playwright too.

## Not yet

- Live runs on nova (proved in the local container: ChatGPT chat and image,
  Qwen, Flow image and Omni video, Gemini music, a YouTube upload and delete).
  Facebook and TikTok Ads have not run under Nova yet.
- `has_not` was silently ignored by the locator shim until 2026-10-31, and
  `_close_tips` closed Studio's upload dialog as a tip. Any Playwright filter
  the shim does not implement fails the same quiet way: add it to
  `resolve.js` and a test before relying on it.
- The dashboard link to `/admin/nova/ui` through the API.
- The compiled build (§1b).
