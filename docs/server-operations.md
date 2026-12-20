# Working on the server

Connecting to a lab that is already deployed, shipping a change to it, and
finding out why something is wrong **on the box** rather than guessing from
here.

[deployment.md](deployment.md) is how the server came to exist. This is how you
live with it afterwards. If nothing is deployed yet, start there.

## Connect

```bash
ssh -i ~/.ssh/nova.key ubuntu@nova.example.com
```

The key is `~/.ssh/nova.key`, and the account is `ubuntu` — it owns
`/opt/homelab`, holds the GitHub deploy key, and is in the `docker` group.
Worth putting in `~/.ssh/config` so the rest of this page's `ssh homelab`
works:

```sshconfig
Host homelab
    HostName nova.example.com
    User ubuntu
    IdentityFile ~/.ssh/nova.key
    ServerAliveInterval 30      # Oracle drops an idle session silently
    ServerAliveCountMax 4
```

Then `ssh homelab`.

`ServerAliveInterval` is not cosmetic. Without it a long `docker compose build`
watched over SSH dies with the connection, and you find out by the log going
quiet rather than by an error.

**If the connection hangs rather than refusing**, it is a firewall, and there
are two — the VCN security list *and* the instance's own iptables. Missing
either looks identical from here. See the Oracle section of
[deployment.md](deployment.md); the short version is that the INPUT chain ends
in REJECT, so a rule appended with `-A` never matches and `-I` is required.

## Deploy

```bash
ssh homelab
homelab deploy
```

**Only what changed:** `homelab deploy dashboard` (or `api worker`, or
`gateway`) pulls, then rebuilds and restarts only the services named. It leaves
everything else running, renders in flight included. That takes minutes, where
a full deploy rebuilds every image one after another. A schema change needs the
full deploy, since `migrate` runs with it.

**The gateway is stopped while images build**, then started again —
however the deploy ends. It is the one service that fills its memory (a
Firefox per busy Flow account), and a build beside it starved the 12 GB host:
load 79 and the API unanswering, where the same deploy with it stopped took 9
minutes at load 2.8 (2026-10-03). Its jobs park on the outage without
spending an attempt, and a film resumes from its checkpoint.

**The dashboard shows a deploy while it runs.** `deploy.sh` writes its step
(pulling, building *service*, starting, checking) to the `deploy` row of
`lab_setting`, and the vitals rail shows it where the GPU meter sits, with
the services, the commits and the time so far, then "Deployed" or "Deploy
failed" for two minutes (`GET /system/deploy`,
`packages/shared/src/deploy-status.ts`). A paused gateway and a restarting
API then read as a deploy rather than as the lab breaking.

`homelab deploy` pulls, rebuilds, migrates and rolls. **It runs under systemd,
not in your shell**, and then follows the journal — so Ctrl-C at the log is
safe and the deploy keeps going. That is deliberate: a build killed between
`migrate` and `up` leaves the database ahead of the code, and run directly over
SSH that is what a dropped connection does.

**If a deploy exits immediately having done nothing**, read the journal rather
than the console — the failure is usually before any output. The one that bites
on a fresh host is git's *"detected dubious ownership"*: the unit has no
`User=`, so it runs as root against a checkout the operator owns, and git
refuses every command. `deploy.sh` now declares the exception itself, so this
self-heals on the next run.

To watch a deploy you detached from:

```bash
journalctl --user -u homelab-deploy -f     # or: homelab logs
```

After any deploy:

```bash
homelab doctor
```

It checks every invariant the deployment relies on, including the two that are
invisible until someone hits them: that `/api/auth` is not being rewritten, and
that the OAuth callback the lab reports actually resolves.

### What a deploy does not do

- **It does rebuild and restart the gateway container** like any other
  service; its profiles are on a volume and survive. A render in flight is
  lost, so deploy when the Jobs page is quiet.
- **It does not reopen sign-up.** `SIGNUP_ENABLED` stays `false` on a public
  host; `deploy.sh bootstrap` creates the operator account and then closes it.
  There are no roles in this application, so the sign-up route is the only
  thing between the internet and the whole lab.
- **It does not overwrite `.env`.** Values are set once at bootstrap, so
  anything you have tuned survives. It does **backfill**: a variable introduced
  by a code change, which this `.env` has never had, gets its default. Nothing
  already set is touched, and changing a value by hand still needs
  `homelab restart` to apply it.

## Debug on the box

### Start here, in this order

```bash
homelab status        # what is running, and what exited non-zero
homelab doctor        # every invariant, with the reason when one fails
homelab logs api      # or: worker · dashboard · postgres · redis · minio
```

`status` distinguishes a container that **exited cleanly** from one that
**failed**. `migrate`, `minio-init` and `registry-sync` are one-shots that are
supposed to exit, so a non-zero exit code is the thing that matters — not the
fact of having stopped.

### A job that failed

The lab records far more than the log shows. Read the row, not the console:

```bash
docker compose exec -T postgres psql -U homelab -d homelab -c \
  "select id, \"toolId\", status, error, \"finishedAt\"
     from job order by \"createdAt\" desc limit 10"
```

Then its events, which carry the progress line and the failure reason:

```bash
docker compose exec -T postgres psql -U homelab -d homelab -c \
  "select level, message, \"createdAt\" from job_event
    where \"jobId\" = '<id>' order by \"createdAt\""
```

A completed job's last event now carries a **preview of what it produced** —
`Completed — video: clip.mp4 · artifactId: a1` — which is usually enough to
tell a run that worked from one that succeeded at the wrong thing.

### A job that is stuck

Almost always a reservation. The scheduler admits work against a declared
budget, and a lease that was never released holds capacity until the worker
restarts:

```bash
docker compose exec -T redis redis-cli --scan --pattern 'lease:*'
docker compose exec -T redis redis-cli get 'resource:used'
```

`homelab restart` clears the ledger by restarting the worker, which is the
blunt fix. Before reaching for it, check whether the job is genuinely running —
a Kaggle or gateway generation legitimately takes minutes, and **killing it
does not stop the work on the other side**, it only stops you hearing about it.

### The queue

```bash
docker compose exec -T redis redis-cli keys 'bull:*'
docker compose exec -T redis redis-cli llen 'bull:tools:wait'
```

Remember that **the database is the source of truth and Redis is transport**.
Completed queue entries are evicted on a timer, so an empty queue says nothing
about history — the `job` table is where history lives.

### Storage

Artifacts are in MinIO on the compose network, not published in production:

```bash
docker compose exec -T minio mc ls --recursive local/homelab-artifacts | tail
```

A row in `artifact` with `status = 'PENDING'` and no object is a two-phase
write that did not finish; the reconciler settles those. A row with `jobId`
null and `source = 'UPLOAD'` is somebody's upload, not an orphan.

### Auth and the reverse proxy

These fail in ways that read as application bugs:

| Symptom | Almost always |
|---|---|
| Every auth route 404s, `get-session` included | Something rewrote `/api/auth/`, or `BETTER_AUTH_URL` has a path. It must be the bare origin. |
| An OAuth credential never connects | `API_PUBLIC_URL` unset or missing its `/api`, so the callback given to the provider is a 404. `homelab doctor` checks both halves. |
| Jobs page never updates, nothing errors | `proxy_buffering` on the SSE route. It has its own `location` block for this reason. |
| Upload fails at 413 | `client_max_body_size` under `ARTIFACT_MAX_BYTES`, or a **proxied** Cloudflare record — the free plan caps uploads at 100 MB and 524s an idle response at 100 s. The record must be DNS-only. |

```bash
sudo nginx -t && sudo tail -50 /var/log/nginx/error.log
```

### The gateway is a container

Every AI gateway node reaches the `gateway` container over the compose
network (`http://gateway:8000`; ADR 0033). It holds the browser sessions on
the `gateway-data` volume, so a gateway node failing is one of three things:

```bash
homelab logs gateway                       # the wrapper's own log
docker compose exec gateway curl -s localhost:8000/health | jq .providers
docker compose exec gateway ls /data/firefox-source   # the imported profiles
```

- **`signed_out`** — the provider dropped the session, or it was never
  imported. Settings → Gateway: press *Sign in* on the account (the gateway's
  own Firefox opens in your tab), or run the import line from the desktop.
- **A Cloudflare page on ChatGPT** — *Fix challenge* on that account. The
  clearance is bound to the browser and IP that earned it, so it has to be
  earned in the gateway's runtime profile, never copied in.
- **Connect-time failure with no useful message** — the SSRF guard:
  `HTTP_ALLOWED_HOSTS` must name `gateway` (`homelab doctor` checks). That
  list is an **exemption list for private addresses**, not an allowlist for
  outbound traffic — a public host needs no entry.

The gateway restarts itself once after an import that adds a *new* account
(compose brings it back); queued Flow videos fail as "shut down before this
job started", which the lab treats as transient and resubmits. A re-import of
an account it already has is picked up live.

The desktop gateway behind its tunnel still works as a second credential
(`./scripts/gateway-tunnel.sh` on the desktop) but nothing depends on
it any more.

**A gateway request that never answers** (a probe, a finish) with no browser
process to look at: `docker kill -s USR1 homelab-gateway-1`, then
`docker logs --tail 200 homelab-gateway-1`. `cli.py` registers `faulthandler`
on `SIGUSR1`, so that prints every thread's stack without stopping anything.

### The box is at load 300 and SSH takes a minute

What 2026-09-27 looked like: load 293 on two cores, RAM and 4 GB of swap
full, `docker ps` timing out, Postgres in crash recovery — and the site
still answering, slowly. The load was not CPU: it was processes waiting on a
disk that was swapping. Three causes, all fixed, all now handled without a
person:

- **The gateway kept every account's browser open for ever** — nine Firefox
  instances for a day and a half inside its 4 GiB cgroup, the kernel
  OOM-killing their tabs every half hour. `gateway/src/core/idle.py` closes a
  browser after 15 idle minutes, and after one minute when the container
  passes 80% of its limit; a browser with a page open or a render in
  progress is never closed.
- **Nothing reaped dead processes.** The container's PID 1 was `uv run`, and
  a headless Firefox refresh was stopped by signalling only its parent, so
  ~1,760 zombies piled up. Every service now has `init: true`, and the
  refresh signals the whole process group.
- **Docker let each container swap as much again as its limit**, so one
  runaway filled the host's swap. `memswap_limit` now equals `mem_limit`.

**A count of browsers is not a memory limit (2026-10-03).** Four browsers in
a 5 GiB gateway did not fit — a Flow Firefox is ~1.1 GB with its content
processes, the gateway's own Python ~1.6 GB — and the kernel killed Firefoxes
mid-launch 21 times in a night. Each kill became a Flow account's
`start_error`, which nothing ever retried, so 14 of 19 accounts sat out for
nine hours while a film queued on the last one and `/health` said `ok`. Three
fixes, none needing a person:

- A start waits for `LAUNCH_HEADROOM_MB` (1300) free under the limit — closing
  an idle browser, else waiting for a render to end — and past the wait
  raises a transient error rather than launching (`make_room`, `core/idle.py`).
- A Flow start that failed for a reason a person cannot fix (a browser killed,
  a timeout) is tried again after a backoff, 30 s doubling to 10 min;
  `state()` reads it ready again once that passes, so the queue picks it up
  (`_record_start_failure`, `wrappers/flow/client.py`). Signed out, no
  session, no project and no credits still wait for a person.
- The worker's account watch alerts on Discord and the phone when Flow has
  work queued and a quarter or fewer of its unbenched accounts usable for 15
  minutes (`flowCapacityLow`, `apps/worker/src/account-watch.ts`).

Behind those, the housekeeper restarts any `homelab.autoheal` service
(gateway, kokoro, stt, piper, api) that stays unhealthy for three minutes or
at ≥ 95% of its memory for five — never twice in 15 minutes, and no more than
four times in six hours, after which it logs that a person is needed.

**CPU is a separate question from memory.** Two cores are shared by the
gateway's browsers, the speech servers, the worker's ffmpeg and the API. So
the background ones carry a low `cpu_shares` (gateway, kokoro, stt, piper
256; worker 512; the rest 1024). That limits nothing on an idle box — a
render still gets both cores — but when the API or the database wants CPU,
the browser waits. And the gateway no longer keeps ChatGPT and Qwen warm
(`KEEPALIVE_SERVICES=gemini`): that loaded both web apps in a browser every
four minutes, all day, for chat nodes the lab no longer has. A Flow render
still costs about a core and a half while it runs, much of it Firefox
decoding the project grid's video tiles; that is real work, and it stops
when the render does.

To see it happening:

```bash
uptime; free -m                                   # load and swap
ps -eo stat --no-headers | cut -c1 | sort | uniq -c   # Z = zombies, D = waiting on disk
sudo dmesg -T | grep -i "out of memory" | tail    # which cgroup is at its ceiling
docker compose logs housekeeper | grep heal:      # what auto-heal did
docker compose logs gateway | grep "Closed .* browser"
```

If it is too far gone for `docker` to answer, `sudo systemctl restart docker`
is the blunt fix; a reboot is the blunter one, and both are safe — jobs are
retried, and gateway renders resume from their checkpoints.

## Reading logs without drowning

`job_event` is by a wide margin the largest table in the schema, and DEBUG
lines dominate it. Filter before you scroll:

```bash
homelab logs worker | grep -vE 'DEBUG|heartbeat'
docker compose logs --since 15m --tail 200 api
```

For one run end to end, go through the database rather than the console — the
console interleaves every job the worker is running.

## Getting a change onto the server safely

1. `pnpm turbo build typecheck lint test` locally. All of it, not the package
   you touched: the registry is a single point that every app compiles against.
2. Commit and push.
3. `ssh homelab && homelab deploy`.
4. `homelab doctor`.
5. Run the thing you changed, once, from the dashboard.

If step 4 fails, `homelab logs` before rolling anything back — most doctor
failures are a `.env` value, not the code that was just shipped.

### Rolling back

There is no automatic rollback, and `homelab deploy` does not take a backup —
run `homelab backup` first when the change carries a migration. It keeps the
last seven; restoring is a `pg_dump` restore plus a checkout of the
previous commit and another deploy. In practice a forward fix is faster,
because a migration that has been applied does not un-apply itself.
