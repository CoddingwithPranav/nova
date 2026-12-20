# ADR 0033 — The gateway lives on the server, and a person reaches its browsers through the dashboard

**Status:** accepted · 2026-09-18

## Context

Every Flow, Gemini, ChatGPT and Qwen node calls the `api-wrapper` gateway,
which drives signed-in Firefox profiles with Playwright. Until now it ran on
the operator's desktop behind a Cloudflare Tunnel, on the theory that a
browser session belongs to the machine and the residential IP that signed in.
In practice the gateway was the lab's least reliable part, and never because
of a provider: the desktop was asleep, the tunnel was down, the operator's own
Firefox held the profile lock, a `pnpm dev` rebuild restarted it mid-render.
A deployed lab whose capacity depends on a laptop lid is not deployed.

What kept it on the desktop was one thing: **a sign-in needs a person and a
screen**, and a headless VM has neither. Sessions expire, Google asks to
"verify it's you", Cloudflare puts a Turnstile in front of ChatGPT the first
time a new IP appears — and each of those is a login page somebody has to
click through *in the browser that will use the session*, because a
Cloudflare clearance is bound to the user agent and IP that earned it.

## Decision

**The gateway is a container beside the API** (`docker/Dockerfile.gateway`,
service `gateway`, hostname `gateway`, never published), built from the
vendored `gateway/`. Its profiles live on the `gateway-data` volume. The
deploy mints `GATEWAY_URL` and `GATEWAY_API_KEY`, and the API seeds the
`api-wrapper` credential from them on every start, so nothing is pasted.

**Sessions get in two ways, both from Settings → Gateway:**

1. **Import.** The dashboard mints a fifteen-minute, single-use token and
   shows one line to run on the machine whose Firefox is signed in. A
   stdlib-only Python script (`apps/api/src/gateway/exporter.py`, served by
   the API) snapshots each profile's cookie jar through SQLite's backup API —
   safe while Firefox runs — deletes every cookie that is not for a provider
   host, deletes `cf_clearance`/`__cf_bm`, adds Qwen's localStorage token,
   and uploads. The gateway **merges** (`core/bundle.py`): a profile of the
   same id is replaced, every other profile is kept, and only an account no
   pool has loaded yet restarts the gateway.
2. **Sign in.** The gateway starts Xvfb and x11vnc on demand, opens *its own*
   Firefox on the profile that needs a person, and the dashboard shows it
   through noVNC over a WebSocket the API bridges. **Finish** closes the
   browser cleanly (which is what flushes its cookies) and reports what the
   profile now holds. One session at a time, fifteen minutes, extendable.

**Which profile is the whole point.** A gateway account has two: the *source*
profile the wrappers read cookies from, and a provider's *runtime* profile —
the persistent Playwright Firefox where a Cloudflare clearance lives. A
Google sign-in goes to the source: Flow re-reads it before every operation
and Gemini on its refresh loop, so it repairs both live, with no restart. A
challenge goes to the runtime: the account is suspended in its pool, the
same Playwright Firefox binary is opened headed on that directory (same
binary, same user agent, so the clearance it earns is the one the headless
run presents), and Finish resumes the account. Logging into the wrong one
looks successful and repairs nothing, which is why the buttons are named
*Sign in* and *Fix challenge* rather than "open browser".

## Consequences

- Nothing outside the VM is a dependency of a generation. The desktop
  gateway and its tunnel still work as a second credential; they are no
  longer required.
- Google and Cloudflare may still challenge a datacentre IP. The design does
  not pretend otherwise: it makes the challenge a one-minute fix from any
  browser, and the VM's public IP stays fixed so it happens rarely.
- The gateway gains an operator surface, `/admin/sessions/*`, behind the same
  `WRAPPER_API_KEY` as everything else; the VNC socket additionally needs a
  per-session token that only the API ever holds. The dashboard talks to the
  API alone, which checks the Better Auth session on the WebSocket upgrade
  exactly as the guard checks it on a request. Nothing serves profile files.
- The bundle never carries the operator's other cookies, on export *and* on
  import (defence in depth, tested).
- `gateway/` is vendored: one history, one commit, and the compose build
  needs no submodule step. Its own tests run with `uv run pytest` there.
- Google AI Mode is not served on the VM. It needs a real Chrome with the
  extension, and nothing in the lab calls it any more.

## Amendment, 2026-09-19

The folder is `gateway/` now (it was `api-wrapper/`), the Python package
`gateway`, the workspace packages `@homelab/gateway-providers` and
`@homelab/tool-gateway`, the docs `docs/tools/gateway.md` and
`docs/guide/gateway.md`. **Three identifiers deliberately kept the old name**,
because they live in the database and in saved graphs: the tool ids
`apiwrapper.*`, the credential type `api-wrapper`, and the scheduler pool
`api-wrapper` (whose lane keys, `api-wrapper:flow`, are in the Redis ledger and
`ResourceLease.pool`). Rewriting 29 live workflow graphs and 200-odd job rows to
change strings no operator sees was not a trade worth making. The code says so
at each site.

Two features left with the rename, both unused by the lab: **Google AI Mode**
(it drove the operator's own Chrome through an extension — nothing a container
can hold — and its only lab caller went with the chat nodes) and the gateway's
**Remotion scene-video route** with the `server/` app behind it (the lab renders
scene video itself, `tools/scene-video`).

**Amended 2026-09-19: a new account needs no other computer.** *Add account*
on the Gateway tab names a profile (`profile-N` by default), opens the
gateway's own stock Firefox on that new directory, and once the login is
there, Finish restarts the gateway to load it — the same restart the import
route already did. The import remains for bringing sessions from a desktop;
it is no longer the only way in.
