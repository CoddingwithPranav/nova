# Nova mobile — `apps/mobile`

Expo SDK 56 · React Native 0.85 · React 19 · Expo Router · TanStack Query ·
Zustand · Axios · expo-secure-store · Reanimated 4. Android first (iOS config
kept, not built). The stack, conventions and build scripts are zivochat's
(`../Ai-Chat-app/zivochat-mobile`); what differs is below. Feature page:
`docs/mobile.md`.

## Commands

```bash
pnpm mobile                 # expo start (Metro) — from the repo root
pnpm mobile:android         # expo run:android — dev build on a device/emulator
pnpm mobile:apk             # prebuild + gradlew assembleRelease → apps/mobile/nova-gradle.apk
pnpm --filter @homelab/mobile apk:eas     # EAS local build → nova-eas.apk (needs `eas init` once)
pnpm --filter @homelab/mobile typecheck | lint | test | doctor
```

**Voice needs a dev build or the APK, never Expo Go** — `modules/audio-route`
is a local native module (with sherpa-onnx inside). Everything else runs in Expo Go.

## Rules

**One server, chosen at sign-in.** `config/server.ts`: production is
`https://host/api` (nginx strips `/api`), a laptop is `http://<LAN>:3001`.
Better Auth is at `<origin>/api/auth` in both — derived from the origin, never
appended to the API base. The Connect screen probes `GET /auth-config` to find
which shape answers.

**A session token is a bearer.** The API runs Better Auth's `bearer()` plugin;
the token from `set-auth-token` is sent as `Authorization: Bearer` on every
request, on image/video/audio sources (`authHeaders()`), and on the voice
socket's upgrade (RN `WebSocket`'s third argument). Nothing in the lab is
public — a media `uri` without the header is a 401.

**Voice is the socket; typing is SSE — one reducer.** `nova/controller.ts` is the
only place a turn is sent. Voice off: `POST …/messages` read with `expo/fetch`.
Voice on: everything (spoken, typed, card answers) over `/nova/voice`, because
the API stops a turn whose SSE stream drops, and a locked phone drops it. Both
feed `lib/nova/turn.ts`. The stored conversation is read back when a turn ends;
the live turn is paint, never merged.

**Nova speaks and hears only here, and the native module holds all of it**
(ADR 0040). `modules/audio-route` (Kotlin):
- call-mode routing (`setCommunicationDevice`, the only way onto a Bluetooth
  headset's microphone);
- 16 kHz capture on `VOICE_COMMUNICATION` (platform echo canceller), fed
  straight to sherpa-onnx's streaming recogniser;
- Kokoro/Piper synthesis written straight to an `AudioTrack` on the same route;
- the headset button, and a `microphone` foreground service.

No audio crosses the bridge or the socket: `heard` goes up and `say` comes down,
as text. Models are downloaded in Settings → Voice (pinned by SHA-256 in
`src/lib/voice/models.ts`), and Talk refuses to start without them; there is no
lab voice to fall back to. Nova never hears herself: the recogniser is shut
from the question to `done`, plus 700 ms. `scripts/fetch-sherpa.sh` runs before
every build.

**Themes are the lab's.** `useTheme()` builds from `@homelab/shared` THEMES —
twelve, chosen per phone under `homelab.theme`. Never a literal colour
(`OrbMark` is the brand exception; platform colours come from `PLATFORMS`).

**Pure logic lives in `src/lib` with a Jest test beside it.** Screens are
proved on a device.

## Inherited from zivochat (each one was a crash)

- **RNGH `Pressable` only** — RN 0.85's crashes under React 19 + Fabric
  ("Cannot read property 'forEach' of null"), surfacing at an innocent Button.
  ESLint refuses `Pressable`/`Touchable*` from `react-native`. No function-style
  `style={({pressed}) => …}`; track pressed state instead. Exactly one non-null
  child under a Pressable. Never `transform: undefined`.
- **Defer teardown out of a press**: anything that unmounts the pressed element
  (closing a sheet, navigating, sign-in/out) runs in `setTimeout(…, 0)`.
- **Every `<Modal>`'s direct child is `GestureHandlerRootView`**, or its taps are
  dead on Android. Use `Sheet` / `ConfirmModal`, never `Alert.alert` for teardown.
- `reactCompiler: false`; `'use no memo'` in pressable components.
- Optional-chain API data before `.map`; default lists to `[]`.
- Errors shown only through `getErrorMessage`. SecureStore only in
  `utils/secureStorage.ts`. API calls only in `hooks/api/*` and the controller.

## Versions

Pinned exactly. SDK 56 patches as `expo-doctor` expects; TypeScript stays at the
repo's 5.9.3 (ADR 0004 — excluded from doctor's check in `package.json`).
`expo-doctor` still flags **Hermes V1's memory regression**, fixed only in
SDK 57 / RN 0.86.2 — the one remaining check.
