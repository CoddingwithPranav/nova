# Running the gateway on a server

The gateway is a container beside the lab — `docker/Dockerfile.gateway` and the
`gateway` service in `docker/compose.yml` at the repository root — on any Linux
host with Docker, amd64 or arm64 (Playwright ships Firefox for both; the
reference deployment is an Oracle Ampere A1). No Firefox on the host, no
display, no tunnel: the lab reaches it over the compose network as
`http://gateway:8000`, and nothing else can.

What the container holds, all under the `/data` volume:

| Path | What |
|---|---|
| `/data/firefox-source/<id>/` | Imported **source** profiles: a stripped `cookies.sqlite` (and Qwen's localStorage database). Every wrapper discovers its accounts here, through `FIREFOX_PROFILE_ROOTS`. |
| `/data/profiles/<provider>/<id>/` | Each provider's **runtime** profile — the persistent Playwright Firefox, where a Cloudflare clearance lives. |
| `/data/output/` | Generated media, served at `/<wrapper>/files/<name>` and swept after `OUTPUT_RETENTION_DAYS`. |
| `/data/chat.sqlite` | Server-side chat history. |

## Getting sessions in

Both ways are driven from the lab's dashboard, **Settings → Gateway**, which
talks to this gateway's `/admin/sessions/*` routes with `WRAPPER_API_KEY`.

**Import from a desktop.** The dashboard mints a one-time token and shows a
one-liner. Run it on the machine whose Firefox is signed in; it uploads a
bundle (`core/bundle.py` format: `manifest.json` + `profiles/<id>/…`) and
`POST /admin/sessions/import` merges it into `/data/firefox-source`. A profile
of the same id is replaced, the others kept — the id is the Firefox profile
directory's name, so two laptops whose profiles are both `default-release`
are the *same* account here. An id no pool has loaded yet makes the gateway
exit so the supervisor restarts it with the new account; a known id is picked
up live (`AccountPool.note_source_changed`).

The same bundle can be made with this checkout's own CLI, gpg-encrypted, and
imported by hand:

```bash
PYTHONPATH=src uv run python scripts/flow_profile_bundle.py export
# copy var/transfer/browser-profiles-*.tar.gz.gpg to the server, then in the container:
PYTHONPATH=src python scripts/flow_profile_bundle.py import /tmp/bundle.tar.gz.gpg --destination /data/firefox-source
```

**Sign in through the gateway's own browser.** `POST /admin/sessions`
`{provider, account, target}` starts Xvfb and x11vnc (`core/display.py`),
opens Firefox on the profile, and answers with a per-session token; the
dashboard shows the display through the `…/vnc` WebSocket and
`POST …/finish` closes Firefox cleanly and reports what the profile holds.

- `target: "source"` — the imported profile. Flow re-reads it before every
  operation, Gemini on its refresh loop, ChatGPT and Qwen on their next
  signed-out relaunch: a Google sign-in here repairs Flow and Gemini with no
  restart.
- `target: "runtime"` — the provider's Playwright profile, opened with the
  same Firefox binary the wrapper drives (`FIREFOX_BINARY`, symlinked to
  Playwright's build). The account is suspended in its pool meanwhile, so
  nothing else opens the profile. This is where a Cloudflare or "unusual
  activity" challenge is cleared: the clearance is bound to the user agent
  and IP that earned it, and copying one from another machine invalidates it.
  A login made here is promoted back to the source jar when the session ends
  (`core/promote.py`), or the next launch would overwrite it with the stale
  source cookies.

One session at a time, fifteen minutes (extendable to an hour), reaped when
it expires or the browser is closed. The display is never running otherwise.

## Datacentre IPs

Google and Cloudflare do challenge them, more often than a residential
address. Keep the VM's public IP fixed, expect a "verify it's you" or a
Turnstile the first time an account is used from it, and clear it through
*Sign in* / *Fix challenge* — that is what the display session is for. Once
cleared from the server's own browser, the session is the server's. A second,
desktop gateway behind a tunnel (the lab's `scripts/gateway-tunnel.sh`)
remains a legitimate second credential when that is not enough.

## Verify

```bash
docker compose exec gateway curl -fsS -H "X-Api-Key: $GATEWAY_API_KEY" localhost:8000/admin/sessions/accounts | jq
docker compose exec gateway curl -fsS -H "X-Api-Key: $GATEWAY_API_KEY" localhost:8000/flow/v1/limits | jq .accounts
```

Then one real generation per provider from the lab (`pnpm verify:gateway`):
listing an account proves its cookies were found; generation proves the
provider accepts this IP and this browser.
