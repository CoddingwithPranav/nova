# The phone app

`apps/mobile` is Nova in a pocket: talk to her through Bluetooth earbuds with
the screen off, approve what she wants to spend, watch what she made, and read
how the channels are doing. Android first; iOS is configured but not built.

It is a client of the same API as the dashboard — no route exists for it
alone. Its stack and conventions are zivochat's (`../Ai-Chat-app`), see
`apps/mobile/CLAUDE.md`.

## Signing in

The Connect screen takes the lab's address and the dashboard account's email
and password. The address is probed with the public `GET /auth-config`, so
`nova.example.com` resolves to `https://nova.example.com/api` and
`192.168.1.5:3001` to the laptop's API directly.

Sign-in is Better Auth's `POST /api/auth/sign-in/email`. The API runs the
**`bearer()` plugin** (`apps/api/src/auth/auth.provider.ts`), so the session
token comes back in `set-auth-token` and is sent as `Authorization: Bearer` —
on REST, on artifact bytes, and on the voice socket's upgrade. The auth guard
and the voice upgrade both try an API key first and fall through to
`getSession`, which the plugin teaches to read the header; a session and a key
share one header. The token is kept in `expo-secure-store`; a 401 sends the app
back to Connect. Sessions last 30 days, as on the dashboard.

## Nova

| Surface | What it does |
|---|---|
| Home | Conversations; **Talk** starts one and opens voice, **Type** opens the chat |
| Chat | The transcript, the live turn (each tool step with its time, ×N when repeated), the four cards — spend, choose a tool, pick fields, save as automation — and Stop |
| Activity | What the conversation started — jobs and runs with live status, their files playable in place — and every step |
| Agent mode | The lab's *Asks first* switch (`nova.autoApprove`), shared with the dashboard. It covers spending only; choices are always asked |
| Voice | Laid out as home: the orb, the greeting and what voice is doing, what she heard and is saying, the same cards; mic, Stop and audio route as chips, the rest under ⋯. **Leaving the screen ends voice** |

A typed turn with voice off is `POST /nova/conversations/:id/messages` over
SSE, exactly as the dashboard's. **With voice on, every turn and every card
answer goes over the voice socket** (text frames only) — the API aborts a turn whose SSE stream
disconnects, and a locked phone disconnects it. Follow-up reports arrive on
`GET …/events` with voice off and on the socket (spoken) with it on.

## Voice and Bluetooth

Nova speaks and hears **only on the phone** (ADR 0040). `modules/audio-route`
is a local Expo module (Kotlin) holding the whole audio path, so no audio
crosses the JS bridge or leaves the phone:

- **Routing is call-style.** A Bluetooth headset's microphone exists only on its
  hands-free link, which Android opens for the *communication device*. A voice
  session therefore runs in `MODE_IN_COMMUNICATION` and picks a route with
  `setCommunicationDevice` (the SCO switches before Android 12).
  - With *Prefer Bluetooth* on, earbuds connecting mid-session take over.
  - A route picked by hand wins while it is connected.
- **Capture** is `AudioRecord` on `VOICE_COMMUNICATION` at 16 kHz, with the
  platform echo canceller, noise suppressor and AGC. It feeds the on-device
  recogniser directly (`Listener.kt`).
- **Hearing:** a streaming zipformer (sherpa-onnx). Words appear as they are
  spoken, and its endpoint rules end an utterance 0.8 s after speech; the
  transcript goes to the lab as `heard`. English only.
- **Speaking:** Kokoro or Piper (sherpa-onnx, `Speaker.kt`) turns each `say`
  sentence into audio. It writes into an `AudioTrack` on
  `USAGE_VOICE_COMMUNICATION`, so she speaks into the same headset.
- **Nova never hears herself:** the recogniser is shut from the question until
  `done`, plus a 700 ms echo tail. The Player is *held* while more sentences
  are being made, so a gap between them doesn't reopen it.
  - Stop is the button, or **one press of the headset's button**.
- **A `microphone` foreground service** keeps it listening with the screen off,
  with an ongoing notification: a microphone that stays open must never be
  ambiguous about it. Voice lives on its own screen: leaving it ends voice
  (a locked screen is not leaving).

Permissions asked at the first Talk: microphone, nearby devices (Bluetooth,
Android 12+), notifications (Android 13+).

## Tools (2026-09-28)

**Tools** runs any lab tool from the phone, with the same manifests
the Automation palette reads (`GET /tools`) — there is no phone list of
tools, and a tool registered in the lab appears here the day it is
registered (CLAUDE.md, "Nodes are derived").

- **What is left out** — `isPhoneTool` in `packages/shared/src/tool-catalogue.ts`:
  publishers and social stats (`social` set, category `publishing` /
  `analytics`), triggers, approval gates, hidden nodes, and the two
  workflow-only nodes (`ideas.next` claims a topic's queue, `series.collect`
  reads a series' posts). `tool-catalogue.test.ts` holds it against the real
  registry — 74 tools on the phone, 16 left out, every one with an icon and a
  group.
- **Icons are the palette's.** The manifest's lucide name through
  `lucide-react-native` (pinned to the dashboard's `lucide-react` version),
  tinted with the category's theme token (`categoryToken`, shared with the
  dashboard's `accentFor`), with the vendor's brand mark in the corner. The
  marks are the dashboard's `brand-mark.tsx`, rendered to SVG strings by
  `pnpm --filter @homelab/dashboard brand-marks:phone` into
  `components/tools/brand-marks.generated.ts` — re-run it after changing a mark.
  `ToolIcon` is the one exception to "Ionicons only".
- **The form is generated** (`components/tools/SchemaForm.tsx`) with the web
  form's rules: `controlFor`, `isFieldVisible`/`visibleFields`,
  `initialValueFor` and `submittableValues`, all in `shared`. Required fields
  first, optional ones behind *More options* (`splitFields`). Every `x-ui`
  control has a phone control (`PHONE_CONTROLS` — a new control fails the
  catalogue test until it does): a file field opens the lab's Files before
  an upload, a sole account is chosen for you, a long list is a searchable
  sheet with the option set's notice.
- **A run is a Job** (`POST /jobs`), polled every 2 s while the screen is
  open: status, progress, the hold reason, *Stop*. Results are the job's
  files (play, view, *Share or save*) and its output's text as copyable
  blocks; *Past runs* reopens one or puts its inputs back. A 400 lands on its
  fields.

## Apps and Runs (2026-09-29)

**Apps** — Home shows the saved mini apps (docs/tools/product.md, Saved apps) as
drawn tiles; *Manage* / *See all* opens the list (rename, remove), and a tile
opens the player (`app/play/[id].tsx`): a full-screen WebView over the app's
file on the phone, at its own origin so its data persists. The ⋯ menu has
**Fix a bug** and **Undo last fix**. The list is persisted with the query cache,
so the row paints on a cold start. **Save this app?** appears under a mini app in
the Tools run, the file viewer and Nova's results.

**Runs** — Home's *Workflow runs* card opens every run, filtered by status; a
failed run shows the failed nodes and why, and **Retry failed** (or **Retry all
failed**) calls `POST /runs/:id/retry-failed` after a confirm.

## Stats and Files

Stats is no longer a tab (2026-09-28): it is **Performance** in the app
drawer, and a chip under the orb on Nova's home.
It is `GET /social/overview|channels|posts|growth` with the period
switch, platform tiles, the growth chart (shared `growthLines`/`niceTicks`),
what the growth loop learned, channel standing, and post detail with both
deletes. Files is `GET /artifacts` with kind, Finals and Bin filters, infinite
scroll, previews in place, keep, rename, delete, share/save through the system
sheet, and upload from photos or any file. Long-press a file to select several
(tap adds or removes, *Select all*, Back cancels) and delete them in one go
(`POST /artifacts/bulk-delete`); a file's own screen has a trash button beside Share.

## Themes

All twelve lab themes (`packages/shared/src/themes.ts`) plus *System*, chosen in
Settings and kept per phone under `homelab.theme`. Components read tokens only;
`splashColors.js` is the default theme's ink, held to it by a test.

## Settings → Voice: the on-device models (2026-09-26)

Nothing speaks or listens until the models are on the phone. Talk says so and
opens Settings.

- **Speak with:** *Piper* (the lab's own voices, int8, about 21 MB each) or
  *Kokoro* (`kokoro-int8-multi-lang-v1_0`, 132 MB, English and Hindi voices in
  one file). Each has a preview that plays with no network.
- **Hearing:** the streaming zipformer (`…-en-kroko-2025-08-06`, 57 MB), which
  is downloaded once.
- **Speak replies / Wait for her name** are the lab settings the server reads.
  They are shared by every phone.
- **Models** download from sherpa-onnx's GitHub releases. Each is pinned by
  SHA-256 (`src/lib/voice/models.ts`) and unpacked beside its final directory,
  then renamed into place. Unpacking Kokoro's bzip2 takes about a minute on a
  Redmi Note 7 Pro, and the button sits at 90% meanwhile.
- **Test speed** measures the time to first audio and the real-time factor on
  the phone itself. Above 0.9 it says "use Piper".
  - Kokoro makes a whole sentence before any of it plays, so the phone speaks a
    long first sentence's opening clause on its own (`splitOpening`).
- **Measured** with sherpa-onnx on a laptop at 2 threads:

  | Engine | Real-time factor | First audio |
  |---|---|---|
  | Kokoro | 0.70 | only once a whole sentence is made |
  | Piper | 0.12 | about 0.5 s |
  | Recogniser | — | 6.5 s of speech decoded in 0.12 s |

  On the Redmi Note 7 Pro (Snapdragon 675), Kokoro's first preview took 16 s
  including the model load.
- **Build:** `scripts/fetch-sherpa.sh` unpacks the sherpa-onnx 1.13.8 release
  AAR (jar + arm64 `.so`, checksum-checked, gitignored) before every build,
  because Gradle refuses a local `.aar` in a library module. The APK grows from
  54 to 79 MB.
- **Licence:** espeak-ng, inside sherpa-onnx, is GPL-3. That is fine for an APK
  installed privately; publishing the APK would mean offering its source.

## Home-screen widgets (2026-09-26)

Three Android widgets, added from the launcher's widget list:

| Widget | Shows | Tap |
|---|---|---|
| **Nova** (2×2, animated) | The orb in the theme's colour: a breathing core, counter-rotating rings, orbiting particles, and a sweep while she works (twice as fast while speaking). "Tap to talk" / listening / speaking; "N reviews waiting" | Opens Home and starts Talk (`homelab://?talk=1`); the review line opens Review |
| **Nova's brain** (4×2, animated) | The real memory graph turning in 3D: each neuron at its stored x/y/z, with perspective, nearer points brighter; the counts | The latest conversation's brain view (`homelab://?brain=1`) |
| **Performance** (4×2) | 7-day views with the change against the week before, a daily sparkline, and views per platform | Stats (`/performance`) |

**How a widget animates.** A widget runs in the launcher's process, where
neither WebGL nor any of our code runs, so the web's three.js scenes cannot be
embedded. What a launcher *does* run is a `ViewFlipper`, flipping on its own
timer.

**The frames are the web's own scenes.** `WidgetFrameCapture` runs the
`@homelab/nova-visual` bundle once in a hidden WebView, and each scene draws a
seamless loop frame by frame (`renderLoopFrame`, over one turn). Three sets are
recorded: the orb at rest, the orb at work, and the brain turning. It records
again only when the theme or the memory changes, only while such a widget
exists, and never while voice is on. Until the first recording, the widgets
draw the Kotlin fallback in `Frames.kt`. `modules/nova-widgets` (Kotlin) therefore renders each animation as a
loop of frames at the widget's own size:
- 16 orb frames at 90 ms;
- 30 brain frames at 120 ms, one full turn.

The frames are PNGs served by URI through `WidgetFramesProvider`. A frame sent
inside the update itself counts against the 1 MB binder limit, and thirty do not
fit. The widget keeps moving with the app closed.

- **State:**
  - The app sends the orb and brain widgets their state (theme tokens, voice
    state, reviews, the graph) through `NovaWidgets.update`.
  - They keep it in SharedPreferences and redraw themselves on add, resize or
    reboot.
  - Performance is a `react-native-android-widget` (a still chart). Its headless
    30-minute task (`src/widgets/task.tsx`) is also when the animated two hear
    from the lab with the app closed.
- **Updates from the app:** on sign-in, on coming to the foreground and on a
  theme change (`useWidgetSync`); the orb follows voice mode live.
- The data read is headless too: the session comes from secure storage, and the
  last answer is cached, so a widget draws at once and offline.
- Previews are rendered from the SVG builders in `src/widgets/draw.ts`:
  `node scripts/widget-previews.ts` (needs `rsvg-convert`).
- **After changing which widgets exist, build with a clean prebuild**
  (`npx expo prebuild --clean`): a plain prebuild keeps the removed receivers
  in the generated manifest.

## Building

```bash
pnpm mobile          # Metro; scan with a dev build, or Expo Go (no voice)
pnpm mobile:android  # dev build onto a connected phone
pnpm mobile:apk      # release APK → apps/mobile/nova-gradle.apk (debug-signed, arm64)
ABIS=arm64-v8a,x86_64 pnpm mobile:apk   # add an emulator's ABI
```

`apk:eas` builds the same locally through EAS; it needs `eas init` once with
the operator's Expo account. The release APK is signed with the debug key —
fine for sideloading, not for a store.

## A channel's idea and profile (2026-10-20)

The channel screen (`channel/[id]`) carries an *Its idea* card: the topic
that posts there (`GET /ideas/topics/by-channel/:id`), how many earlier
ideas it has had, and two buttons:

- *New idea from a reel* opens `channel/new-idea`.
- *Edit channel* opens `channel/edit`. It appears for gateway channels only.

Both are described in `docs/ideas-studio.md` (Change a channel's idea) and
`docs/channels.md` (Editing a channel). A change-of-idea review opens on
`ReelIdeaChangeCard` instead of the channel-picking `ReelReviewCard`.

## Known limits

- iOS is a stub module: no voice until the Swift side is written and built on a Mac.
- `expo-doctor` flags Hermes V1's memory regression on SDK 56; the fix ships
  with SDK 57 / React Native 0.86.2.
- Whether a given headset's button reaches the app while in call mode varies by
  headset; the on-screen Stop always works.

## The orb and the brain (2026-09-26)

The voice screen draws **the dashboard's own orb and neuron brain**, not a
port. `@homelab/nova-visual` holds the three.js scenes (`OrbScene`,
`BrainScene`, their meshes and shaders); the dashboard's `orb.tsx` and
`brain.tsx` are thin React hosts over them, and the package's build bundles
the same scenes into one HTML document (`@homelab/nova-visual/embed-html`,
~1 MB with three.js) that `NovaVisual` runs in a `react-native-webview`.

The page fetches nothing — the phone holds the session. `NovaVisual` posts the
theme's tokens (written as the same `--color-*` variables the web reads), the
memory graph (`GET /nova/memory/graph`, query key `['nova','brain']`), Nova's
state and voice level (~20 Hz), the ids a turn `recalled` (so neurons fire, as
on the web), and the chosen view; the page answers with the tapped neuron,
which opens `NeuronSheet` (`GET /nova/memory/neuron?id=`). A successful
`remember`/`forget` re-reads the graph. The Orb·Brain choice is per phone
(`prefsStore.novaView`).

**Nothing may be drawn over the WebView to be tapped** — an Android WebView
takes every touch inside its bounds, so the Orb·Brain switch sits below it.

## Navigation and the glass look (2026-10-16)

There is **no tab bar**. The operator's design (an HTML prototype) replaced
it, and the old home screen with it.

- **Home** (`app/(tabs)/index.tsx`) is the orb, a greeting and one question
  (`lib/nav/home.ts` — with voice on, what voice is doing, by `micLabel`'s
  rule), three chips (Performance, Runs with its failed count, Tools) and a
  **glass prompt pill**: type and send (a new conversation with `?ask=`), or
  tap the waveform — or the orb — to talk. With voice on the pill becomes
  Back to voice, Stop and End voice. A widget still lands here as `?talk=1` or
  `?brain=1`.
- **The app drawer** (`app/drawer.tsx`) is the grid button top left: every
  top-level screen as a tile (`lib/nav/tiles.ts`) — Performance, Tools, Files,
  Apps, Runs (badged with failed runs), Review (badged with waiting reviews),
  Accounts, Settings, Nova Chats — and the runs under them. A
  transparent-modal *route*, so Android's back closes it; a tile pops it and
  pushes its screen. Each of those screens has a back and the same grid
  button. Ideas and Stories still open from Performance's and Review's title
  bars. The `(tabs)` folder kept its name so every link still resolves.
- **Nova Chats** slide in from the right — the **CHATS** tab on the home
  screen's right edge, or the drawer's tile (`?chats=1`): searchable by title
  (`searchConversations`), grouped Today / Yesterday / Earlier, newest first —
  that is "continue" now — with **New**. Long-press renames or deletes.
  **Clear all history** is `DELETE /nova/conversations`: every conversation
  but one still answering; Nova's memory is kept.
- **Glass** is the theme's own tokens plus an alpha (`colors.glass` in
  `theme/tokens.ts`, tested per theme): `Card`, `Chip`, `Input`, raised
  `IconButton`s, sheets' edges and the action bars take it; buttons are pills,
  the switch is a sliding pill (`Toggle`), counts are `Badge`s, and `toast()`
  shows one line at the top. Behind every `Screen` is `Ambient` — a static
  SVG: a wash from the top and a horizon from the bottom. **No blur on
  cards**: a list of blurred cards is the costliest thing a phone can draw.
  The orb screens' ambient is the horizon only, because the orb's WebView
  frame is opaque (its bloom pass writes one) and a glow behind it would end
  in a hard edge.
- **A covered orb draws nothing.** Screens open over home now, so
  `NovaVisual` posts `{type: 'pause'}` (`@homelab/nova-visual`) while its
  screen is not focused, the chat drawer covers it, or the app is in the
  background — measured 1,640 GL draws a second to none.

## Notification and zoom (2026-09-26)

- **The notification** says what she is doing and has **Stop** (or **Stop
  speaking**) and **End voice**, public on the lock screen. The buttons are
  service intents to `VoiceService`, handed to the module as
  `onNotificationAction`; `updateVoiceNotification` rewrites the text on each
  status change.
- **The theme is the lab's** (`appearance`), or System per phone; the mark
  (`OrbMark`) takes the theme's signal and trace colours.
- **Pinch** zooms the orb and the brain (`@homelab/nova-visual`, two pointers).

## Review by topic

The Review screen groups pending reviews by the approval's `category` — an
automated Ideas topic names itself — with a chip per topic to show one. A
review that carries a topic or an upload kit gets **Share video** under its
player: the file is downloaded with the session and handed to Android's share
sheet (YouTube and Facebook are in it); the title, description and caption are
in the kit below, one tap to copy. On a topic review the answers read *Posted*
and *Skip* (still APPROVED and REJECTED underneath).

**Stories** is its own screen, opened from the book button in Review's title
bar (a tab until 2026-10-06): a long story's script
waiting for the go-ahead (`isStoryApproval`), with its logline on the row, a
count on the book button and its own bell. Review leaves those out. A story's buttons read *Approve* and
*Reject* — approving one starts a film's renders; nothing is posted.

## Accounts, sign-in, and push

- **Accounts** (the app drawer, or Review → *Accounts*, with a count of the ones needing a
  person): every gateway account — Flow, Gemini, ChatGPT, Qwen — with its state
  (ready, signed out, flagged by Flow until …, would not load), last night's check
  and clips today. **Unflag** clears a Flow flag (confirm first). **Check now**
  on a row tries that one account at once — the
  button to press after Sign in → Finish; **Check all** in the header starts the
  same verification pass as the dashboard's *Refresh* and shows how far it got.
  A gateway that does not answer offers **Restart gateway** (the container beside
  the API only, through the housekeeper); while a restart runs — that one, or the
  one a new sign-in schedules — the screen says so and polls every 3 s.
- The **Accounts · N** chip and the list read the same rows (`accountRows`):
  the roster (what the gateway learned by working, e.g. a Flow run meeting a
  signed-out profile), the checks (nightly, Check now, Finish, the worker's
  5-minute watch) and Flow's flags. A newly bad account also pushes. A flagged
  row offers **Recover** (`app/recover.tsx`): Open Flow, Check now, Clear the
  flag.
- **Add** makes a new profile, or — for ChatGPT and Qwen — signs into an
  **existing** one (`profilesForProvider` in `shared`): a profile already holding
  a Google login makes *Continue with Google* one tap. Either way, a provider
  that had not loaded the profile restarts the gateway once to load it.
- **Sign in** opens the gateway's own Firefox on the account's **source**
  profile (`POST /gateway/:cred/sessions`) and shows it in a WebView through the
  dashboard's `/remote-viewer` page. A WebView's socket cannot carry the bearer,
  so the app mints a one-time, 60-second ticket (`POST …/sessions/:id/ticket`)
  that the API's VNC bridge accepts as `?ticket=` (`vnc-tickets.ts`). The text
  box types into the focused field (Google ignores a paste), **Paste** types
  the clipboard, **Enter ↵**, **+15 min**, and **Finish** blocks the screen
  until the browser has closed and saved the login.
- **Push** (`expo-notifications`): account problems (the nightly check), a Flow
  account flagged, and a review ready under its topic; tapping opens Accounts or
  the review. The app registers its Expo push token with `POST /devices` after
  sign-in; the worker sends through Expo's push service (`push.ts`) and forgets a
  token Expo reports as `DeviceNotRegistered`. Signing out removes this phone's
  token first (`DELETE /devices/:token`), so a signed-out phone stops ringing.
- **Which reviews ring is per phone, per topic, and opt-in.** Only a review
  whose node chose *Phone app* (`provider: 'mobile'`) rings at all. Settings →
  **Notifications** has a master switch, one switch per topic
  (`GET /approvals/topics`: the Ideas topics plus every category a phone review
  carried in the last 90 days) and **Other** for reviews that name no topic; a
  new topic starts **off**. The Review screen's bell on a topic's header switches it
  in one tap. The choice is stored on the `device` row (`reviewTopics` as
  `topicKey`s, `reviewUncategorised`, `reviewsEnabled`;
  `GET/PUT /devices/:token/review-topics`) and filtered in the worker **before**
  sending (`wantsReview` in `shared`), so a muted topic is never sent. Account
  alerts ignore it. Phones registered before this shipped were back-filled with
  every topic seen so far, so none went silent on the upgrade.
- **Tapping a review** opens `/approval/<id>`, from a killed app too (after
  Connect, if the session had gone); deciding it clears the notification.

### Push: one-time setup (the operator's accounts)

1. **Done 2026-09-28**: the EAS project is `@pranavninja/homelab-nova`, its id
   written into `app.config.js` (`eas init` cannot edit a JS config; run it from
   `apps/mobile`, never the repo root). `EAS_PROJECT_ID` overrides it.
2. Firebase console → new project → add an Android app with package
   `xyz.zivochat.nova` → download **google-services.json** into `apps/mobile/`.
3. Firebase → Project settings → Service accounts → *Generate new private key*,
   then `npx eas-cli credentials` → Android → *Google Service Account Key for
   FCM V1* → upload it.
4. Rebuild the APK (`pnpm mobile:apk`). Until then the app builds and works
   without push — it polls as before.
