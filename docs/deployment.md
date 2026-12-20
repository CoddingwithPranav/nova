# Deployment

Running the lab on a server, behind nginx and a real certificate, with the AI
gateway as a container beside it and its browser sessions imported from — or
signed into through — the dashboard.

The target this was built and tested against is an **Oracle Cloud Always Free
Ampere A1, 2 OCPU / 12 GB, Ubuntu 24.04**. Nothing here is Oracle-specific
except the firewall section; any Ubuntu host with a public IP works.

```
                    ┌─ nginx :443 ────────────────────┐
   browser ────────▶│  /      → dashboard :3000       │
                    │  /api/  → API :3001             │
                    └─────────────┬───────────────────┘
                                  │ compose network
  postgres · redis · minio · worker · kokoro · gateway :8000 · housekeeper
                                                        │
                                   api-wrapper: Playwright Firefox on
                                   imported profiles; Xvfb + x11vnc only
                                   while someone signs in through
                                   Settings → Gateway
```

## Why one origin

The dashboard authenticates with a Better Auth **session cookie** issued by the
API. Serving both from one hostname makes that cookie first-party: no CORS
preflight, no `SameSite=None`, and nothing for Safari's tracking prevention to
object to. It also makes the dashboard image portable, because
`NEXT_PUBLIC_API_URL` is inlined at build time and the production value is the
relative `/api`.

Two consequences worth knowing:

- **`/api/auth/` is the one path nginx does not rewrite.** Everything else
  under `/api/` is forwarded with the prefix stripped, but Better Auth
  composes its router path from `baseURL`'s path plus `basePath` and answers
  only there — rewrite underneath it and every auth route 404s, `get-session`
  included, with nothing in the log to say why. So `basePath` stays
  `/api/auth`, `BETTER_AUTH_URL` is the bare origin, and that location
  forwards unchanged. Keeping the two identical also keeps the absolute URLs
  Better Auth generates correct, which matters the day social sign-in is
  configured.
- **`API_PUBLIC_URL` exists because of that.** With `BETTER_AUTH_URL` pinned to
  the bare origin, anything that builds a URL the *outside* has to reach builds
  one without the `/api` the API is actually mounted behind. The OAuth callback
  did exactly that: the lab reported
  `https://host/credentials/oauth/callback`, a 404, while the route was at
  `https://host/api/credentials/oauth/callback`. Google redirected there, the
  grant never completed, and it read as a YouTube credential that simply would
  not connect. `deploy.sh` sets `API_PUBLIC_URL="https://$DOMAIN/api"`, and
  `doctor` proves both that the callback resolves and that the reported value
  carries the prefix.
- `location /api/jobs/stream` is declared separately with **`proxy_buffering
  off`**. With buffering on, nginx holds each server-sent event until its
  buffer fills: the Jobs page shows nothing changing and no error appears
  anywhere. It is the most common way this deployment looks broken while being
  up.

## This deployment, concretely

The one that exists, so nobody has to rediscover it. Everything here was
verified against the running host.

| | |
|---|---|
| Host | `nova.example.com` — Oracle Cloud Always Free Ampere A1, Ubuntu |
| SSH | `ssh -i ~/.ssh/nova.key ubuntu@nova.example.com` |
| Checkout | `/opt/homelab`, owned by `ubuntu`, branch `automation-platform` |
| Remote | `git@github.com:CoddingwithPranav/project-nova.git` — **SSH, private** |
| Compose project | `homelab` (`homelab-api-1`, `homelab-worker-1`, …) |
| Gateway | the `gateway` container, `http://gateway:8000` on the compose network (ADR 0033) |

Put this in `~/.ssh/config` on whatever machine you work from and the rest of
the docs' `ssh homelab` works:

```sshconfig
Host homelab
    HostName nova.example.com
    User ubuntu
    IdentityFile ~/.ssh/nova.key
    ServerAliveInterval 30      # Oracle drops an idle session silently
    ServerAliveCountMax 4
```

`ServerAliveInterval` is not cosmetic: without it a long build watched over SSH
dies with the connection, and you find out by the log going quiet rather than
by an error.

### The deploy runs as `ubuntu`, and has to

`homelab-deploy.service` used to declare no `User=`, so it ran as **root** —
and failed three times in a row, each with a different fatal error at the same
`git pull`:

```
fatal: detected dubious ownership in repository at '/opt/homelab'
fatal: $HOME not set
Host key verification failed.
```

One cause behind all three. Root owns none of what a deploy needs: the checkout
belongs to `ubuntu`, the GitHub deploy key is in `~ubuntu/.ssh`, and systemd
gives a service no `HOME`, so there is nowhere to look for a global git config
or a `known_hosts`. Fixing each error only exposed the next.

The unit now sets `User=` from `stat -c '%U'` on the checkout — read, not
assumed to be `ubuntu`, because the bootstrap account differs by image and a
wrong name fails at the pull with a message about host keys that says nothing
about users. That account is already in the `docker` group and has passwordless
sudo, which is what `doctor` needs for `nginx -t`.

If you ever run `deploy.sh` by hand as a *different* user, `git_here` passes
`-c safe.directory=` per command — no global config, no `HOME` required.

### A deploy backfills `.env`, it does not rewrite it

`write_env` runs at bootstrap and never again, which is right for anything you
have tuned. But a variable *introduced by a code change* would then never reach
an existing deployment — `API_PUBLIC_URL` was exactly that, and without it the
OAuth callback fix is inert while the deploy still reports success.

So `cmd_deploy` calls `backfill_env`, which sets only what is absent or still a
shipped placeholder. Your own edits survive; re-running is a no-op. **When you
add a required variable, add it there too.**

## Before you start

**A domain with an A record pointing at the VM, DNS-only.** If the record is
proxied through Cloudflare (an orange cloud), `deploy.sh` refuses to continue,
and it is right to. On the free plan, behind that proxy:

- uploads are capped at **100 MB**, well under `ARTIFACT_MAX_BYTES`;
- a response idle for **100 seconds** becomes a 524 — which is what an idle job
  stream is;
- and the HTTP-01 challenge depends on the proxy passing port 80 through.

Grey-cloud the record, wait for the TTL, then deploy. You can turn the proxy
back on afterwards with SSL mode *Full (strict)* if you want the origin IP
hidden; the two limits above still apply.

## The Oracle side

Console steps this script cannot do for you.

1. **Instance.** Compute → Instances → Create.
   - Image **Ubuntu 24.04**, shape **VM.Standard.A1.Flex**, 2 OCPU / 12 GB.
   - Boot volume **100 GB** (the default 47 GB is tight once images, the
     object store and a swap file are on it). The free allowance is 200 GB
     total across all volumes.
   - Add your SSH public key.
   - A1 capacity is genuinely scarce in busy regions. "Out of host capacity" is
     a real answer, not a misconfiguration — retry, or pick another
     availability domain.
2. **Ingress.** Networking → Virtual Cloud Networks → your VCN → the subnet →
   its Security List → Add Ingress Rules:

   | Source | Protocol | Destination port |
   |---|---|---|
   | `0.0.0.0/0` | TCP | 80 |
   | `0.0.0.0/0` | TCP | 443 |

   This is separate from the instance's own iptables, which `deploy.sh` opens.
   **Missing either one looks identical from outside: the connection hangs.**
3. **Keep it busy.** Always Free instances are reclaimed after being idle for
   seven days — under 20% CPU, under 20% network, under 10% memory. A lab that
   polls schedules and runs a workflow now and then stays comfortably above
   that; one you leave switched off does not.

## Bootstrap

```bash
ssh -i ssh-key.key ubuntu@<ip>
sudo mkdir -p /opt/homelab && sudo chown $USER /opt/homelab
git clone <your remote> /opt/homelab
cd /opt/homelab
./scripts/deploy.sh bootstrap
```

It asks for a domain, an email for Let's Encrypt expiry notices, and the
operator account to create. Everything else it works out or generates.

In order, it: checks the host has the RAM and disk to build; verifies the A
record actually points here (a failed certbot run counts against Let's
Encrypt's rate limit, which is per registered domain per week); adds a 4 GB
swap file; installs Docker, nginx and certbot; opens 80 and 443 in iptables and
tells you to do the same in the VCN; writes `.env`; configures nginx and gets a
certificate; builds and starts the stack; installs the systemd units; creates
your account and then **closes sign-up**.

Idempotent throughout — re-running it fills in what is missing and changes
nothing else. `--dry-run` prints every command it would run without running
any of them.

### What it generates

`BETTER_AUTH_SECRET`, `POSTGRES_PASSWORD`, `MINIO_ROOT_PASSWORD`,
`S3_SECRET_ACCESS_KEY`, `HOMELAB_API_KEY` and `CREDENTIAL_MASTER_KEYS`, all
with `openssl rand`. It replaces the placeholder values `.env.example` ships
(`change-me-…`, `homelab-dev-secret`) rather than treating them as configured —
they read as "set" to any check that only asks whether a value is present,
which is how a lab ends up signing its session cookies with a secret published
in this repository.

> **Back up `CREDENTIAL_MASTER_KEYS`.** Lose it and every credential in the
> vault is permanently unreadable. `homelab backup` includes it.

### Resource budget

`deploy.sh` sets `RESOURCE_VRAM_MB=0` and `RESOURCE_GPU_SLOTS=0`, because the
VM has no GPU. That is load-bearing rather than tidy: the scheduler then
refuses GPU work outright instead of admitting a job the machine cannot run.
The Kaggle nodes are unaffected — the GPU they use is Kaggle's.

Memory is budgeted at two thirds of the machine. The budget is a declaration,
not a reading (`docs/adr/0006`).

Once it is up, [server-operations.md](server-operations.md) is the runbook:
connecting, shipping a change, and debugging on the box.

## Day to day

```bash
homelab status        # what is running
homelab logs [svc]    # follow logs
homelab restart       # restart the stack, no rebuild
homelab deploy        # pull, rebuild, migrate, roll
homelab backup        # database + object store + .env
homelab doctor        # check every invariant
```

`homelab deploy` runs under systemd rather than in your shell, and follows the
journal. That is deliberate: a deploy pulls, rebuilds three images and applies
migrations, and run over SSH it dies with the connection — a build killed
between `migrate` and `up` leaves the database ahead of the code. Ctrl-C at the
log is safe; the deploy keeps going.

### The units

| Unit | What |
|---|---|
| `homelab.service` | `docker compose up -d`, oneshot with `RemainAfterExit`. Starts the lab at boot. `systemctl restart homelab` is the restart. |
| `homelab-deploy.service` | One `deploy.sh deploy --yes`, for the reason above. |

Docker's own `restart: unless-stopped` does the supervising. systemd adds a
boot-time start and one name to type.

### Backups

`homelab backup` writes a timestamped directory under `/var/backups/homelab`
holding a `pg_dump`, a mirror of the object store, and `.env`. It keeps the
last seven — enough to notice a bad deploy, not enough to fill the boot volume.

To restore: `docker compose up -d postgres`, then
`gunzip -c postgres.sql.gz | docker compose exec -T postgres psql -U homelab -d homelab`.

## The AI gateway

The gateway is the `gateway` container (`docker/Dockerfile.gateway`,
built from the vendored `gateway/`). It drives Flow, Gemini, ChatGPT and
Qwen through signed-in Firefox profiles on the `gateway-data` volume, is
reached by the API and the worker as `http://gateway:8000`, and is never
published. `deploy.sh` mints `GATEWAY_API_KEY`, sets `GATEWAY_URL`, adds
`gateway` to `HTTP_ALLOWED_HOSTS` (a compose hostname is a private address),
and the API seeds the `api-wrapper` credential from those two on its next
start — nothing to paste. `homelab doctor` checks the container answers.

Sessions get in from **Settings → Gateway** (ADR 0033):

- **Import sessions from this computer.** Press *Make a link*, run the line it
  shows on the machine whose Firefox is signed in. It downloads a small
  stdlib-only script from this API, snapshots the provider cookies out of
  every Firefox profile (nothing else — no history, no passwords, no other
  site's cookies, no Cloudflare clearance), and uploads them under a
  fifteen-minute single-use token. A new account restarts the gateway to load
  it; a re-import of a known one is picked up live.
- **Sign in / Fix challenge.** When a provider wants a person — a sign-in, a
  second factor, "verify it's you", a Cloudflare challenge — press the button
  on the account's row. The gateway opens *its own* Firefox on the right
  profile on a virtual display and the dashboard shows it in the tab. Log in,
  press **Finish**. *Sign in* opens the source profile (fixes Gemini and Flow
  at once, no restart); *Fix challenge* opens the provider's runtime profile,
  where a Cloudflare clearance has to be earned by the browser that will use
  it.

The VNC stream is a WebSocket under `/api/gateway/…/vnc`, bridged by the API
after checking the session cookie; nginx's `/api/` block already forwards
upgrades, so no location was added.

**The desktop gateway still works** as a second credential — `./scripts/gateway-tunnel.sh`
on the desktop, base URL `https://gateway.<domain>`, and *no*
`HTTP_ALLOWED_HOSTS` entry for it (that list is for private addresses). It is
no longer required for anything.

## Disk

BuildKit keeps every layer it ever built, and a lab deployed a few times a day
refills a week of cache in a week — 148 GB of a 193 GB disk, twice. Two
things bound it now:

- `deploy.sh deploy` prunes the build cache to a **20 GB ceiling**
  (`--max-used-space`, not an age filter, which cannot bound a cache that is
  refilled daily).
- **Settings → Storage → Reclaim** frees it on demand: build cache above a 2 GB
  floor and images no container uses, through the `housekeeper` container —
  the only one holding the Docker socket, and all it can do with it. Volumes
  (Postgres, MinIO, the gateway's browser profiles) and the lab's own images
  are never touched. `homelab doctor` checks it answers.

The gateway also sweeps its own generated media after `OUTPUT_RETENTION_DAYS`
(7): the lab copies every file into MinIO the moment a job completes, so the
gateway's copy is dead weight after that.

## Moving your integration keys across

```bash
./scripts/sync-integrations.sh
```

Signs in to both labs, exports the credentials with their secrets, shows a
dry-run of what would change, and applies it on your confirmation. The document
never touches a file that outlives the run.

Two things it cannot carry: **pool slots**, which describe the machine rather
than the key, and the **AI gateway's base URL**, which differs by definition.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Connection to :443 hangs | The VCN security list, or the instance iptables. Both are needed. `homelab doctor` checks the local half. |
| Jobs page never updates | `proxy_buffering` on the SSE route. `homelab doctor` checks the response is `text/event-stream`. |
| Every auth route 404s | Something rewrote `/api/auth/`, or `BETTER_AUTH_URL` has a path in it. It must be the bare origin. |
| An OAuth credential never connects | `API_PUBLIC_URL` is unset or has no `/api`, so the callback handed to the provider is a 404. `homelab doctor` checks both halves. Register the exact URI the credential dialog shows. |
| Large upload fails at 413 | `client_max_body_size` below `ARTIFACT_MAX_BYTES`, or a Cloudflare proxy in front. |
| Worker restarts constantly | `CREDENTIAL_MASTER_KEYS` missing or malformed. It fails at boot by design. |
| Gateway nodes fail at connect | `HTTP_ALLOWED_HOSTS` lacks `gateway` (`homelab doctor` says), or the container is down (`homelab logs gateway`). |
| A gateway node says `signed_out` | Settings → Gateway → *Sign in* on that account; or re-run the import line from your desktop. |
| ChatGPT fails with a Cloudflare page | Settings → Gateway → *Fix challenge* on the ChatGPT account: the clearance must be earned in the gateway's own browser. |
| Build killed with no message | Out of memory. Check the swap file exists. |
| Certbot refuses | The A record does not point here, or it is proxied. |
| `homelab deploy` exits at once, console shows only "Deploying" | Read `sudo journalctl -u homelab-deploy -n 30`. The failure is before any output — historically a git ownership, `$HOME` or host-key error from the unit running as the wrong user. |
| A new `.env` variable is missing after a deploy | It was added to `write_env` (bootstrap only) and not to `backfill_env`. |
| `homelab --help` reports an unknown command | Fixed — the first argument was read as the command before the flag loop saw it. |

## What this deployment still does not do

- **No roles.** Every authenticated principal can reach every destructive
  route. Sign-up being closed is what stands between the internet and the lab.
- **No offsite backup.** `homelab backup` writes to the same boot volume it is
  protecting.
- **One host.** Postgres, Redis, MinIO and the worker share a machine and a
  failure domain.
