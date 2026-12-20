#!/usr/bin/env bash
#
# Deploy the AI Home Lab to an Ubuntu host, behind nginx and a real
# certificate.
#
#   ./scripts/deploy.sh bootstrap    first run: install, configure, TLS, start
#   ./scripts/deploy.sh deploy       pull, rebuild, migrate, roll
#   ./scripts/deploy.sh restart      restart the stack, no rebuild
#   ./scripts/deploy.sh status       what is running
#   ./scripts/deploy.sh logs [svc]   follow logs
#   ./scripts/deploy.sh backup       database + object store + .env
#   ./scripts/deploy.sh doctor       check every invariant this script relies on
#
# Idempotent throughout, the same contract as `pnpm tools:init`: it detects
# rather than assumes and never overwrites a value someone already set. Running
# `bootstrap` twice is a no-op with a summary.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$APP_DIR/.env"
# Recomputed by `use_docker` once we know whether this session can reach the
# daemon socket — an answer that changes partway through a first bootstrap.
COMPOSE=(docker compose --env-file "$ENV_FILE" -f "$APP_DIR/docker/compose.yml")
NGINX_SITE="/etc/nginx/sites-available/homelab"
BACKUP_DIR="/var/backups/homelab"

DOMAIN="${DOMAIN:-}"
EMAIL="${EMAIL:-}"
ASSUME_YES=0
DRY_RUN=0
NO_PULL=0

# ─── Output ──────────────────────────────────────────────────────────────────
if [[ -t 1 ]]; then B=$'\e[1m'; R=$'\e[31m'; G=$'\e[32m'; Y=$'\e[33m'; N=$'\e[0m'
else B=''; R=''; G=''; Y=''; N=''; fi

step() { printf '\n%s▸ %s%s\n' "$B" "$*" "$N"; }
ok()   { printf '  %s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '  %s!%s %s\n' "$Y" "$N" "$*"; }
die()  { printf '\n  %s✗ %s%s\n\n' "$R" "$*" "$N" >&2; exit 1; }

# Every mutating command goes through this, so --dry-run is honest rather than
# aspirational: if a line does not run through `run`, it does not change
# anything.
run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then printf '  [dry-run] %s\n' "$*"; return 0; fi
  "$@"
}
run_sh() {
  if [[ "$DRY_RUN" -eq 1 ]]; then printf '  [dry-run] %s\n' "$1"; return 0; fi
  bash -c "$1"
}

# ─── Arguments ───────────────────────────────────────────────────────────────

# The header comment is the help text, so there is one description of this
# script rather than two that drift.
usage() { sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; }

COMMAND="${1:-bootstrap}"
[[ $# -gt 0 ]] && shift || true
EXTRA=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --email)  EMAIL="$2"; shift 2 ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    # Deploy the checkout as it is: for trying a change on the box before it
    # is committed (rsync it up first). Never what systemd runs.
    --no-pull) NO_PULL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) EXTRA+=("$1"); shift ;;
  esac
done

# ─── .env helpers ────────────────────────────────────────────────────────────
# Reads a value without sourcing the file: .env holds secrets with characters a
# shell would happily interpret.
env_get() {
  [[ -f "$ENV_FILE" ]] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed 's/^"//; s/"$//'
}

# The values .env.example ships that must never reach a public host.
#
# They read as "set" to any check that only asks whether a value is present,
# which is how a lab ends up signing its session cookies with a secret that is
# published in this repository. Treated as absent, so env_set replaces them.
PLACEHOLDERS='^(change-me|homelab-dev-secret|homelab-app-dev-secret)'

is_placeholder() {
  [[ -z "$1" ]] && return 0
  [[ "$1" =~ $PLACEHOLDERS ]]
}

# Sets a value, replacing the line if it exists (commented or not) and
# appending if it does not. Never overwrites a real value unless --force.
#
# The key must sit at the start of the line, optionally behind `# ` — exactly
# one space. That is not fussiness: .env.example documents several variables
# with an indented example inside a comment block, and a looser pattern rewrote
# the *documentation* for CREDENTIAL_MASTER_KEYS into a live assignment while
# leaving the real, empty one below it untouched. The vault key came out blank,
# and the worker refuses to boot without one.
env_set() {
  local key="$1" value="$2" force="${3:-}"
  local current; current="$(env_get "$key")"
  if ! is_placeholder "$current" && [[ "$force" != "force" ]]; then return 0; fi
  if [[ "$DRY_RUN" -eq 1 ]]; then printf '  [dry-run] set %s\n' "$key"; return 0; fi
  if grep -qE "^#? ?$key=" "$ENV_FILE"; then
    python3 - "$ENV_FILE" "$key" "$value" <<'EDIT'
import re, sys
path, key, value = sys.argv[1], sys.argv[2], sys.argv[3]
text = open(path).read()
text = re.sub(rf'^#? ?{re.escape(key)}=.*$', f'{key}="{value}"', text, count=1, flags=re.M)
open(path, 'w').write(text)
EDIT
  else
    printf '%s="%s"\n' "$key" "$value" >> "$ENV_FILE"
  fi
}

# Appends an entry to a comma-separated list variable, once. `env_set` will
# not touch a value an operator has set, and HTTP_ALLOWED_HOSTS usually is one
# — so a hostname a new release needs (the compose-network Kokoro service) is
# merged in rather than overwritten.
env_append_list() {
  local key="$1" entry="$2"
  local current; current="$(env_get "$key")"
  local IFS=','; local item
  for item in $current; do
    [[ "${item// /}" == "$entry" ]] && return 0
  done
  unset IFS
  local next
  if [[ -z "$current" ]]; then next="$entry"; else next="$current,$entry"; fi
  env_set "$key" "$next" force
}

# Whether to reach the Docker daemon directly or through sudo.
#
# `usermod -aG docker` does not affect a session that is already open: a
# process keeps the group list it was given at login. On a first bootstrap that
# is always the case — the group is added and the build starts moments later in
# the same shell, and the socket is refused. Reconnecting would fix it and is
# no use to a script, so this falls back to sudo for the rest of the run. The
# next login has the group and needs neither.
DOCKER_VIA_SUDO=0
use_docker() {
  if docker info >/dev/null 2>&1; then
    COMPOSE=(docker compose --env-file "$ENV_FILE" -f "$APP_DIR/docker/compose.yml")
  elif sudo -n docker info >/dev/null 2>&1; then
    COMPOSE=(sudo docker compose --env-file "$ENV_FILE" -f "$APP_DIR/docker/compose.yml")
    DOCKER_VIA_SUDO=1
  else
    die "Cannot reach the Docker daemon, with or without sudo."
  fi
}

secret() { openssl rand -base64 32 | tr -d '\n'; }
token()  { openssl rand -hex 32; }

confirm() {
  [[ "$ASSUME_YES" -eq 1 ]] && return 0
  printf '  %s [y/N] ' "$1"; read -r reply
  [[ "$reply" =~ ^[Yy]$ ]]
}

# ═══ bootstrap ═══════════════════════════════════════════════════════════════

preflight() {
  step "Preflight"
  [[ "$(id -u)" -ne 0 ]] || die "Run this as your normal user, not root. It uses sudo where it needs to."

  # A dry run rehearses the script anywhere — including the developer laptop it
  # was written on, which is neither Debian nor willing to prompt for a
  # password. The checks still report; they just do not stop the rehearsal.
  if [[ "$DRY_RUN" -eq 1 ]]; then
    sudo -n true 2>/dev/null || warn "sudo would prompt here"
    command -v apt-get >/dev/null || warn "not a Debian host — apt steps would not run"
  else
    sudo -n true 2>/dev/null || sudo true || die "This needs sudo."
    command -v apt-get >/dev/null || die "This script targets Ubuntu/Debian."
  fi

  local mem_mb disk_gb
  mem_mb=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1024 ))
  disk_gb=$(( $(df --output=avail -k "$APP_DIR" | tail -1) / 1024 / 1024 ))
  ok "$(uname -m), ${mem_mb} MB RAM, ${disk_gb} GB free"

  if [[ "$DRY_RUN" -eq 0 ]]; then
    # Building the dashboard is the peak. Below this it will OOM partway
    # through `next build`, which surfaces as a killed process and nothing else.
    [[ "$mem_mb" -ge 3500 ]] || die "Needs at least 4 GB of RAM; found ${mem_mb} MB."
    [[ "$disk_gb" -ge 15 ]]  || die "Needs at least 15 GB free; found ${disk_gb} GB."
  fi
}

ask_domain() {
  step "Site"
  if [[ -z "$DOMAIN" ]]; then
    [[ "$ASSUME_YES" -eq 1 ]] && die "--domain is required with --yes."
    read -rp "  Domain (e.g. nova.example.com): " DOMAIN
  fi
  [[ -n "$DOMAIN" ]] || die "A domain is required."
  if [[ -z "$EMAIL" ]]; then
    [[ "$ASSUME_YES" -eq 1 ]] && die "--email is required with --yes."
    read -rp "  Email for Let's Encrypt expiry notices: " EMAIL
  fi
  [[ "$EMAIL" == *@* ]] || die "That does not look like an email address."
  ok "$DOMAIN  <$EMAIL>"
}

check_dns() {
  step "DNS"
  # Only honoured during a rehearsal. There is deliberately no way to skip this
  # on a real run: certbot failures count against Let's Encrypt's rate limit,
  # and the limit is per registered domain per week.
  if [[ "$DRY_RUN" -eq 1 && "${SKIP_DNS_CHECK:-0}" == "1" ]]; then
    warn "DNS check skipped (rehearsal)"
    return 0
  fi
  local public resolved
  # Oracle's instance metadata first — it knows the address even when the
  # instance cannot reach the internet yet.
  public="$(curl -fsS -m 5 -H 'Authorization: Bearer Oracle' \
            http://169.254.169.254/opc/v2/vnics/ 2>/dev/null \
            | grep -o '"publicIp"[^,]*' | head -1 | cut -d'"' -f4 || true)"
  [[ -n "$public" ]] || public="$(curl -fsS -m 5 https://api.ipify.org || true)"
  [[ -n "$public" ]] || die "Could not determine this host's public IP."
  ok "This host is $public"

  resolved="$(getent ahostsv4 "$DOMAIN" | awk '{print $1}' | head -1 || true)"
  [[ -n "$resolved" ]] || die "$DOMAIN does not resolve. Point an A record at $public and try again."

  if [[ "$resolved" == "$public" ]]; then
    ok "$DOMAIN → $resolved"
    return 0
  fi

  # A Cloudflare-proxied record resolves to Cloudflare, not to us. HTTP-01 can
  # still work through the proxy, but two things silently break behind it: the
  # free plan caps an upload at 100 MB, and it returns 524 on a response idle
  # for 100 seconds — which is exactly what an idle job stream is. Both are
  # things this lab does.
  #
  # The whole check in one python process, deliberately: the list is fetched
  # from a host that redirects, so a shell loop over `curl` output cheerfully
  # feeds an HTML error page into an address parser.
  # Fetched with curl, not from python: Cloudflare answers 403 to urllib's
  # default user agent, and the URL redirects, so the naive fetch returns an
  # HTML error page. python only parses; anything that is not a CIDR is
  # ignored, so a bad response degrades to "not Cloudflare" rather than to a
  # crash.
  if curl -sL --max-time 10 https://www.cloudflare.com/ips-v4 \
     | python3 -c '
import ipaddress, sys

address = ipaddress.ip_address(sys.argv[1])
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        network = ipaddress.ip_network(line)
    except ValueError:
        continue
    if address in network:
        sys.exit(0)
sys.exit(1)
' "$resolved"
  then
    warn "$DOMAIN resolves to $resolved, a Cloudflare address — the record is proxied."
    cat <<'EOF'

    Set that DNS record to "DNS only" (grey cloud) before continuing. Behind
    Cloudflare's proxy on the free plan:

      • uploads are capped at 100 MB, well under ARTIFACT_MAX_BYTES;
      • a response idle for 100s becomes a 524, which is an idle job stream;
      • and the HTTP-01 challenge depends on the proxy passing port 80 through.

    Grey-cloud it, wait for the TTL, and re-run. You can turn the proxy back on
    afterwards with SSL mode "Full (strict)" if you want the origin hidden —
    the two limits above still apply.

EOF
    die "Refusing to request a certificate against a proxied record."
  fi

  die "$DOMAIN resolves to $resolved but this host is $public. Fix the A record first — a failed certbot run counts against Let's Encrypt's rate limit."
}

ensure_swap() {
  step "Swap"
  if [[ "$(swapon --show --noheadings | wc -l)" -gt 0 ]]; then
    ok "Swap already configured"; return 0
  fi
  # Two OCPUs building Next.js plus forty TypeScript packages will spike well
  # past steady-state. Swap is the difference between slow and OOM-killed.
  run sudo fallocate -l 4G /swapfile
  run sudo chmod 600 /swapfile
  run sudo mkswap /swapfile
  run sudo swapon /swapfile
  run_sh "grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null"
  ok "4 GB swap file created"
}

install_packages() {
  step "Packages"
  run sudo apt-get update -qq
  run sudo apt-get install -y -qq ca-certificates curl gnupg git jq openssl \
      nginx certbot python3-certbot-nginx iptables-persistent fail2ban

  if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then
    ok "Docker already installed"
  else
    # Docker's own repository, not Ubuntu's `docker.io`: the compose plugin and
    # a buildkit new enough for `COPY --parents` both come from here.
    run_sh "sudo install -m 0755 -d /etc/apt/keyrings"
    run_sh "curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg --yes"
    run_sh "sudo chmod a+r /etc/apt/keyrings/docker.gpg"
    run_sh "echo \"deb [arch=\$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \$(. /etc/os-release && echo \$VERSION_CODENAME) stable\" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null"
    run sudo apt-get update -qq
    run sudo apt-get install -y -qq docker-ce docker-ce-cli containerd.io \
        docker-buildx-plugin docker-compose-plugin
    ok "Docker installed"
  fi
  run sudo usermod -aG docker "$USER"
  run sudo systemctl enable --now docker
  if [[ "$DRY_RUN" -eq 0 ]]; then
    use_docker
    [[ "$DOCKER_VIA_SUDO" -eq 1 ]] \
      && note "Using sudo for Docker this run; your shell gets the docker group at next login."
  fi
  ok "Packages ready"
}

open_firewall() {
  step "Firewall"
  # Two layers, and missing either looks identical from outside: a connection
  # that hangs.
  #
  # Ubuntu's Oracle image ships an INPUT chain that ends in REJECT, so a rule
  # appended with -A never matches. -I puts it in front. Deliberately not ufw:
  # enabling it on an Oracle image routinely drops the SSH session it was typed
  # into.
  for port in 80 443; do
    # The probe must match the rule exactly as it is inserted below, including
    # the conntrack match — otherwise it never finds it and every run appends
    # another identical copy.
    if sudo iptables -C INPUT -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT 2>/dev/null; then
      ok "iptables already allows $port"
    else
      run sudo iptables -I INPUT 1 -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT
      ok "iptables now allows $port"
    fi
  done
  run_sh "sudo netfilter-persistent save >/dev/null 2>&1 || sudo iptables-save | sudo tee /etc/iptables/rules.v4 >/dev/null"

  cat <<EOF

  The other layer is Oracle's, and this script cannot reach it. In the console:

    Networking → Virtual Cloud Networks → your VCN → Subnet → Security List
    Add two ingress rules:
      Source 0.0.0.0/0   IP Protocol TCP   Destination port 80
      Source 0.0.0.0/0   IP Protocol TCP   Destination port 443

EOF
  if [[ "$DRY_RUN" -eq 0 ]]; then
    printf '  Press enter once those rules exist. '
    [[ "$ASSUME_YES" -eq 1 ]] || read -r _
  fi
}

write_env() {
  step "Configuration"
  if [[ ! -f "$ENV_FILE" ]]; then
    run cp "$APP_DIR/.env.example" "$ENV_FILE"
    ok "Created .env from .env.example"
  else
    ok ".env already exists — filling only what is unset"
  fi
  run chmod 600 "$ENV_FILE"

  # Secrets. env_set never replaces a non-empty value, so re-running bootstrap
  # cannot rotate a key out from under the data it protects — which for
  # CREDENTIAL_MASTER_KEYS would make every stored credential unreadable.
  env_set BETTER_AUTH_SECRET     "$(secret)"
  env_set POSTGRES_PASSWORD      "$(token)"
  env_set MINIO_ROOT_USER        "homelab"
  env_set MINIO_ROOT_PASSWORD    "$(token)"
  env_set S3_ACCESS_KEY_ID       "homelab-app"
  env_set S3_SECRET_ACCESS_KEY   "$(token)"
  # How the worker authenticates to the API — on `@Internal()` routes only,
  # which today is the one a Discord decision is posted to. It used to be
  # HOMELAB_API_KEY, filled with a random token that was never registered as an
  # API key, so every Discord click was a 401 nobody saw.
  env_set INTERNAL_API_TOKEN     "$(token)"
  env_set CREDENTIAL_MASTER_KEYS "v1:$(secret)"
  # The AI gateway container's own key. The API seeds an `api-wrapper`
  # credential from these two on every deploy, so no one pastes them anywhere.
  env_set GATEWAY_API_KEY        "$(token)"
  env_set GATEWAY_URL            "http://gateway:8000"
  env_set HOUSEKEEPER_URL        "http://housekeeper:9000"

  # Addresses. These *are* forced: they describe this deployment, and a stale
  # localhost left over from .env.example breaks auth in a way that reads as a
  # login bug.
  env_set API_URL             "https://$DOMAIN/api"      force
  # The bare origin, not the API base. Better Auth composes its router path
  # from this URL's path plus `basePath` (`/api/auth`); a `/api` here would
  # make that `/api/api/auth` and 404 every auth route.
  env_set BETTER_AUTH_URL     "https://$DOMAIN"           force
  # And this is why that cannot be the only public URL. Anything the *outside*
  # has to reach — an OAuth callback a provider redirects to — needs the `/api`
  # the reverse proxy mounts this API behind. Deriving the callback from
  # BETTER_AUTH_URL sent Google to `https://host/credentials/oauth/callback`,
  # which is a 404, and no YouTube grant could ever complete.
  env_set API_PUBLIC_URL      "https://$DOMAIN/api"      force
  env_set CORS_ORIGIN         "https://$DOMAIN"          force
  env_set NEXT_PUBLIC_API_URL "/api"                     force
  env_set STORAGE_PROVIDER    "s3"                       force
  env_set S3_ENDPOINT         "http://minio:9000"        force
  env_set S3_BUCKET           "homelab-artifacts"

  # Capacity. A declared budget, not a reading (ADR 0006). VRAM zero is
  # correct and load-bearing: with no GPU the scheduler must refuse GPU work
  # outright rather than admit a job the box cannot run. Kaggle nodes are
  # unaffected — the GPU they use is Kaggle's.
  local cores mem_mb budget
  cores="$(nproc)"
  mem_mb=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1024 ))
  budget=$(( mem_mb * 2 / 3 ))
  env_set RESOURCE_CPU_CORES  "$cores"    force
  env_set RESOURCE_MEMORY_MB  "$budget"   force
  env_set RESOURCE_VRAM_MB    "0"         force
  env_set RESOURCE_GPU_SLOTS  "0"         force
  # Eight: most jobs wait on the gateway or Antigravity, and admission is the
  # gate. At two, a film's hours-long render held a slot and every other job
  # queued behind it (nova, 2026-10-03).
  env_set WORKER_CONCURRENCY  "8"         force

  # Open now so bootstrap can create the operator account; closed at the end.
  env_set SIGNUP_ENABLED "true" force
  ok "Configuration written (budget: ${cores} cores, ${budget} MB)"
}

configure_nginx() {
  step "nginx"
  run_sh "sed 's|__DOMAIN__|$DOMAIN|g' '$APP_DIR/deploy/nginx/homelab.conf.template' | sudo tee '$NGINX_SITE' >/dev/null"
  run sudo ln -sf "$NGINX_SITE" /etc/nginx/sites-enabled/homelab
  run sudo rm -f /etc/nginx/sites-enabled/default
  run sudo nginx -t
  run sudo systemctl reload nginx
  ok "Site configured for $DOMAIN"

  # fail2ban bans an address that keeps failing or tripping the sign-in limit
  # above, and SSH guessers (deploy/fail2ban/jail.d/homelab.local).
  run sudo cp "$APP_DIR/deploy/fail2ban/filter.d/homelab-auth.conf" /etc/fail2ban/filter.d/
  run sudo cp "$APP_DIR/deploy/fail2ban/jail.d/homelab.local" /etc/fail2ban/jail.d/
  run sudo systemctl enable --now fail2ban
  run sudo systemctl restart fail2ban
  ok "fail2ban guarding sign-in and SSH"

  # certbot runs on *every* bootstrap, not only the first.
  #
  # The template written above is HTTP-only — it has to be, so the ACME
  # challenge can complete before a certificate exists. But that means every
  # re-run overwrites the `listen 443` block certbot installed last time. A
  # second bootstrap used to leave the site serving plain HTTP with a perfectly
  # good certificate sitting unused on disk, and nothing said so.
  #
  # `--keep-until-expiring` makes this safe to repeat: certbot reinstalls the
  # nginx configuration but only requests a new certificate when the current
  # one is near expiry, so re-running cannot burn the rate limit.
  if [[ "$DRY_RUN" -eq 1 ]]; then
    ok "[dry-run] would install TLS for $DOMAIN"
  else
    run sudo certbot --nginx -d "$DOMAIN" -m "$EMAIL" --agree-tos \
        --redirect --keep-until-expiring --non-interactive
    run sudo nginx -t
    run sudo systemctl reload nginx
    ok "TLS installed and HTTP→HTTPS redirect in place"
  fi

  # certbot's own timer handles renewal; this makes nginx pick the new cert up
  # without a manual reload at 3am.
  run_sh "printf '#!/bin/sh\nsystemctl reload nginx\n' | sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh >/dev/null"
  run sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
}

# Every image, one after the other.
#
# `compose build` builds them all at once, and the box builds while the whole
# lab is running on it. On 2026-09-25 the dashboard's Next build and the
# api/worker build, side by side, pushed a 12 GB VM into swap until sshd could
# not answer its banner: 45 minutes unreachable and a forced reboot from the
# Oracle console, with the old images still serving afterwards. One at a time,
# with the heap capped in the Dockerfiles, peaks at one build's worth. The
# shared Node stages are cached after the first, so the rest is little extra.
build_images() {
  local service
  if [[ "$DRY_RUN" -eq 1 ]]; then run "${COMPOSE[@]}" build "<each service, in turn>"; return 0; fi
  # `homelab deploy dashboard`: only the services named (DEPLOY_SERVICES).
  for service in ${DEPLOY_SERVICES:-$("${COMPOSE[@]}" config --services)}; do
    deploy_status running "Building $service"
    run "${COMPOSE[@]}" build "$service"
  done
}

# The gateway is the one service that fills its memory limit — a Firefox per
# busy Flow account, up to 7 GiB — and a build beside it starved the 12 GB host:
# load 79, the API unanswering, a 25-minute build (nova, 2026-10-03). Stopped
# for the build, the same deploy took 9 minutes at load 2.8. Nothing is lost:
# a job that needs the gateway parks on the outage without spending an attempt
# (ADR 0028), and a film resumes from its checkpoint. The EXIT trap brings it
# back however the deploy ends, so a failed build cannot leave it stopped.
# Progress for the dashboard: the vitals rail shows it where the GPU meter
# sits (packages/shared/src/deploy-status.ts). Written to the `deploy` row of
# lab_setting, because Postgres stays up through a deploy that restarts the
# API. Best effort: a deploy never fails because its progress could not be
# written, and bootstrap runs before Postgres exists.
DEPLOY_STARTED=""
DEPLOY_FROM=""
DEPLOY_TO=""
DEPLOY_DONE=0
deploy_status() {
  [[ "$DRY_RUN" -eq 1 ]] && return 0
  local state="$1" step="$2" now services from to finished json
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  [[ -n "$DEPLOY_STARTED" ]] || DEPLOY_STARTED="$now"
  services="$(printf '%s\n' ${DEPLOY_SERVICES:-} | sed '/^$/d;s/.*/"&"/' | paste -sd, -)"
  from="${DEPLOY_FROM:+\"$DEPLOY_FROM\"}"; from="${from:-null}"
  to="${DEPLOY_TO:+\"$DEPLOY_TO\"}"; to="${to:-null}"
  finished=null; [[ "$state" == running ]] || finished="\"$now\""
  json="{\"state\":\"$state\",\"step\":\"$step\",\"services\":[$services],\"from\":$from,\"to\":$to,\"startedAt\":\"$DEPLOY_STARTED\",\"updatedAt\":\"$now\",\"finishedAt\":$finished}"
  "${COMPOSE[@]}" exec -T postgres psql -q -U homelab -d homelab -c \
    "INSERT INTO lab_setting (key, value, \"updatedAt\") VALUES ('deploy', '$json'::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, \"updatedAt\" = now()" \
    >/dev/null 2>&1 || true
}

# However the deploy ends: the gateway comes back, and a deploy that never
# reached its end is reported failed rather than left "running" in the rail.
on_deploy_exit() {
  resume_gateway
  [[ "$DEPLOY_DONE" -eq 1 ]] || deploy_status failed "Failed — homelab logs for why"
}

GATEWAY_PAUSED=0
# The small images build in seconds on their own; stopping Flow for them
# would cost renders for nothing.
LIGHT_SERVICES=" housekeeper sandboxer sandbox-egress "
pause_gateway() {
  [[ "$DRY_RUN" -eq 1 ]] && return 0
  if [[ -n "${DEPLOY_SERVICES:-}" ]]; then
    local service heavy=0
    for service in $DEPLOY_SERVICES; do [[ "$LIGHT_SERVICES" == *" $service "* ]] || heavy=1; done
    [[ "$heavy" -eq 1 ]] || return 0
  fi
  if [[ -n "$("${COMPOSE[@]}" ps -q --status running gateway 2>/dev/null)" ]]; then
    "${COMPOSE[@]}" stop -t 20 gateway >/dev/null 2>&1 && GATEWAY_PAUSED=1
    ok "Gateway stopped for the build — its jobs park and resume"
  fi
}
resume_gateway() {
  [[ "$GATEWAY_PAUSED" -eq 1 ]] || return 0
  GATEWAY_PAUSED=0
  "${COMPOSE[@]}" up -d --no-deps gateway >/dev/null 2>&1 && ok "Gateway started again" || warn "Gateway did not start — homelab logs gateway"
}

prune_build_cache() {
  # BuildKit keeps every layer it ever built, and an age filter cannot bound a
  # cache that is refilled daily: 168h let it reach 142 GB of a 193 GB disk
  # once, and 135 GB again three weeks later. A ceiling can. 30, not 20: at 20
  # every deploy's fresh Node layers pushed out the piper image's pip install
  # and voice downloads. Partial deploys prune too — they never did, and the
  # cache reached 91 GB on 2026-10-03.
  run_sh "docker image prune -f >/dev/null"
  run_sh "docker builder prune -f --max-used-space 30GB >/dev/null"
}

start_stack() {
  step "Building and starting"
  warn "On two cores this takes 10–20 minutes the first time."
  build_images
  run "${COMPOSE[@]}" up -d --remove-orphans
  ok "Containers started"

  step "Waiting for the API"
  if [[ "$DRY_RUN" -eq 1 ]]; then ok "[dry-run] skipped"; return 0; fi
  for _ in $(seq 1 60); do
    if curl -fsS -m 5 "http://127.0.0.1:3001/health" >/dev/null 2>&1; then
      ok "API is healthy"; return 0
    fi
    printf '.'; sleep 5
  done
  "${COMPOSE[@]}" logs --tail 40 api
  die "The API did not become healthy."
}

install_services() {
  step "Services"
  # The deploy unit runs as whoever owns the checkout, because that is the
  # account holding the git key and the docker group membership. Read from the
  # directory rather than assumed to be `ubuntu`: the bootstrap user differs by
  # image, and a wrong name here fails at the pull with a message about host
  # keys that says nothing about users.
  local app_user; app_user="$(stat -c '%U' "$APP_DIR")"
  for unit in homelab homelab-deploy; do
    run_sh "sed -e 's|__APP_DIR__|$APP_DIR|g' -e 's|__APP_USER__|$app_user|g' '$APP_DIR/deploy/systemd/$unit.service' | sudo tee /etc/systemd/system/$unit.service >/dev/null"
  done
  run_sh "sed 's|__APP_DIR__|$APP_DIR|g' '$APP_DIR/deploy/bin/homelab' | sudo tee /usr/local/bin/homelab >/dev/null"
  run sudo chmod +x /usr/local/bin/homelab
  run sudo systemctl daemon-reload
  # `enable`, not `enable --now`: the stack is already up, and `up -d` again
  # would be a no-op that still counts as a restart of the one-shot.
  run sudo systemctl enable homelab.service
  ok "homelab.service enabled at boot; 'homelab' command installed"
}

create_operator() {
  step "Operator account"
  if [[ "$DRY_RUN" -eq 1 ]]; then ok "[dry-run] skipped"; return 0; fi

  # If anyone already has an account, sign-up has served its purpose.
  local users
  users="$("${COMPOSE[@]}" exec -T postgres psql -U homelab -d homelab -tAc \
           'select count(*) from "user"' 2>/dev/null || echo 0)"
  if [[ "${users//[^0-9]/}" -gt 0 ]]; then
    ok "An account already exists ($users)"
  else
    local email password code
    # Scriptable, because bootstrap is often driven over SSH with no terminal
    # to prompt on. The password is read from the environment rather than an
    # argument so it never lands in the process list or the shell history.
    email="${OPERATOR_EMAIL:-}"
    password="${OPERATOR_PASSWORD:-}"
    if [[ -z "$email" ]]; then read -rp "  Operator email: " email; fi
    if [[ -z "$password" ]]; then
      read -rsp "  Operator password (8+ chars): " password; printf '\n'
    fi
    [[ ${#password} -ge 8 ]] || die "Better Auth requires at least 8 characters."
    # Straight to the API on loopback: nginx refuses /api/auth/sign-up from
    # outside (deploy/nginx/homelab.conf.template), always.
    code="$(curl -s -o /tmp/signup.json -w '%{http_code}' \
      -X POST "http://127.0.0.1:3001/api/auth/sign-up/email" \
      -H 'Content-Type: application/json' \
      --data "$(jq -nc --arg e "$email" --arg p "$password" \
                '{email:$e,password:$p,name:"Operator"}')")"
    rm -f /tmp/signup.json
    [[ "$code" =~ ^2 ]] || die "Sign-up failed (HTTP $code)."
    ok "Created $email"
  fi

  # And now shut the door. There are no roles in this application — every
  # authenticated principal reaches every destructive route — so an open
  # sign-up endpoint on a public IP is an open door to the whole lab.
  env_set SIGNUP_ENABLED "false" force
  run "${COMPOSE[@]}" up -d api
  ok "Sign-up closed"
}

cmd_bootstrap() {
  preflight
  ask_domain
  check_dns
  ensure_swap
  install_packages
  open_firewall
  write_env
  configure_nginx
  start_stack
  install_services
  create_operator

  local healthy=1
  cmd_doctor || healthy=0

  if [[ "$healthy" -eq 1 ]]; then
    printf '\n  %s%sThe lab is up.%s\n' "$G" "$B" "$N"
  else
    # Do not claim success over a failing doctor. The checks above name what is
    # wrong; `homelab doctor` re-runs them once it is fixed.
    printf '\n  %s%sBootstrap finished, but some checks failed.%s\n' "$Y" "$B" "$N"
    printf '  Fix what is listed above, then run: homelab doctor\n'
  fi

  cat <<EOF

    ${B}https://$DOMAIN${N}

  Next:
    • Settings → Integrations, add your provider keys — or copy them from
      another lab with  ./scripts/sync-integrations.sh
    • Settings → Gateway: import your signed-in Firefox sessions from your
      desktop with the command it shows, then sign in from there when a
      provider asks for a person
    • Back up ${B}CREDENTIAL_MASTER_KEYS${N} from .env somewhere safe. Lose it and
      every stored credential becomes permanently unreadable.

  Day to day:  homelab status | logs | restart | deploy | backup | doctor

EOF
}

# ═══ deploy / restart / status / logs / backup ═══════════════════════════════

# ─── Git, on a checkout this user does not own ───────────────────────────────
#
# Two things bite here, and both only under systemd.
#
# `homelab-deploy.service` declares no `User=`, so it runs as **root** while the
# checkout is owned by the operator. Git's `safe.directory` protection then
# refuses every command with "detected dubious ownership", and the deploy dies
# at the pull having done nothing — reported by systemd as an exit code, which
# is not where anyone looks first.
#
# The obvious fix, `git config --global --add safe.directory`, does not work
# here: the unit has no `HOME`, so git cannot find a global config to read or
# write and fails with "$HOME not set" instead. Passing the exception per
# command needs neither a home directory nor any global state, and is scoped to
# exactly this repository rather than granting it process-wide.
git_here() {
  git -c safe.directory="$APP_DIR" -C "$APP_DIR" "$@"
}

# ─── Filling in what a new release needs and this .env has never had ─────────
#
# `write_env` runs at bootstrap and never again, which is right for anything an
# operator may have tuned — but it means a variable *introduced by a code
# change* never reaches a deployment that already exists. `API_PUBLIC_URL` was
# exactly that: the OAuth callback fix is inert without it, and the only signal
# would have been `doctor` failing a check nobody had a reason to connect to a
# deploy that reported success.
#
# So a deploy backfills. Nothing is forced here — `env_set` writes only where
# the value is absent or still a shipped placeholder — so an operator's own
# edits survive, and re-running this is a no-op.
backfill_env() {
  [[ -f "$ENV_FILE" ]] || return 0
  local domain; domain="${DOMAIN:-$(env_get CORS_ORIGIN | sed 's|https\?://||')}"
  [[ -n "$domain" ]] || return 0

  local before; before="$(env_get API_PUBLIC_URL)"
  # Where this API answers as the outside reaches it. Not BETTER_AUTH_URL,
  # which is deliberately the bare origin so Better Auth serves at /api/auth.
  env_set API_PUBLIC_URL "https://$domain/api"
  [[ "$before" == "$(env_get API_PUBLIC_URL)" ]] || ok "Filled in API_PUBLIC_URL"

  # The worker's credential for posting Discord decisions. A deployment from
  # before it existed gets one here; both containers read it from .env.
  if [[ -z "$(env_get INTERNAL_API_TOKEN)" ]]; then
    env_set INTERNAL_API_TOKEN "$(token)"
    ok "Generated INTERNAL_API_TOKEN"
  fi

  # The Kokoro TTS service lives on the compose network, which is a private
  # address, and the worker's SSRF guard refuses it until it is named here.
  local hosts_before; hosts_before="$(env_get HTTP_ALLOWED_HOSTS)"
  env_append_list HTTP_ALLOWED_HOSTS kokoro
  [[ "$hosts_before" == "$(env_get HTTP_ALLOWED_HOSTS)" ]] || ok "Added kokoro to HTTP_ALLOWED_HOSTS"

  # Nova's voice containers, which the `tts.piper` and `stt.local` nodes now
  # reach through the same guard.
  hosts_before="$(env_get HTTP_ALLOWED_HOSTS)"
  env_append_list HTTP_ALLOWED_HOSTS piper
  env_append_list HTTP_ALLOWED_HOSTS stt
  [[ "$hosts_before" == "$(env_get HTTP_ALLOWED_HOSTS)" ]] || ok "Added piper and stt to HTTP_ALLOWED_HOSTS"

  # The AI gateway container. A deployment from before it existed gets its key
  # and address here; `gateway` is a compose hostname, private like kokoro.
  if [[ -z "$(env_get GATEWAY_API_KEY)" ]]; then
    env_set GATEWAY_API_KEY "$(token)"
    ok "Generated GATEWAY_API_KEY"
  fi
  env_set GATEWAY_URL "http://gateway:8000"
  env_set HOUSEKEEPER_URL "http://housekeeper:9000"
  hosts_before="$(env_get HTTP_ALLOWED_HOSTS)"
  env_append_list HTTP_ALLOWED_HOSTS gateway
  [[ "$hosts_before" == "$(env_get HTTP_ALLOWED_HOSTS)" ]] || ok "Added gateway to HTTP_ALLOWED_HOSTS"
}

cmd_deploy() {
  [[ "$DRY_RUN" -eq 1 ]] || use_docker
  step "Deploying"
  [[ -f "$ENV_FILE" ]] || die "No .env — run bootstrap first."

  trap on_deploy_exit EXIT
  deploy_status running "Pulling"
  local before after
  before="$(git_here rev-parse HEAD)"
  if [[ "${NO_PULL:-0}" -eq 1 ]]; then
    warn "Not pulling — deploying the checkout as it is"
  else
    run git_here pull --ff-only
  fi
  after="$(git_here rev-parse HEAD)"
  DEPLOY_FROM="$(git_here rev-parse --short "$before")"
  DEPLOY_TO="$(git_here rev-parse --short "$after")"
  if [[ "$before" == "$after" ]]; then
    ok "Already at $(git_here rev-parse --short HEAD) — rebuilding anyway to pick up .env changes"
  else
    ok "$(git_here rev-parse --short "$before") → $(git_here rev-parse --short "$after")"
  fi

  backfill_env
  pause_gateway
  build_images
  if [[ -n "${DEPLOY_SERVICES:-}" ]]; then
    # Only what was named, without touching what it depends on: a dashboard
    # change must not restart the API, the worker or a render in flight.
    ok "Deploying only: $DEPLOY_SERVICES"
    deploy_status running "Starting"
    # shellcheck disable=SC2086
    run "${COMPOSE[@]}" up -d --no-deps $DEPLOY_SERVICES
    resume_gateway
    prune_build_cache
    ok "Deployed"
    deploy_status running "Checking"
    cmd_doctor
    DEPLOY_DONE=1
    deploy_status succeeded "Deployed"
    return 0
  fi
  # `up -d` reruns migrate and minio-init (both one-shot and idempotent) and
  # recreates only the services whose image or config changed.
  deploy_status running "Starting"
  run "${COMPOSE[@]}" up -d --remove-orphans
  GATEWAY_PAUSED=0 # `up -d` started it with the rest
  prune_build_cache
  ok "Deployed"
  deploy_status running "Checking"
  cmd_doctor
  DEPLOY_DONE=1
  deploy_status succeeded "Deployed"
}

cmd_restart() {
  [[ "$DRY_RUN" -eq 1 ]] || use_docker
  step "Restarting"
  run "${COMPOSE[@]}" restart
  ok "Restarted"
}

cmd_status() {
  [[ "$DRY_RUN" -eq 1 ]] || use_docker
  "${COMPOSE[@]}" ps
  printf '\n'
  systemctl is-enabled homelab.service >/dev/null 2>&1 \
    && ok "homelab.service enabled at boot" \
    || warn "homelab.service is not enabled at boot"
}

cmd_logs() {
  [[ "$DRY_RUN" -eq 1 ]] || use_docker
  if [[ ${#EXTRA[@]} -gt 0 ]]; then "${COMPOSE[@]}" logs -f --tail 200 "${EXTRA[@]}"
  else "${COMPOSE[@]}" logs -f --tail 200; fi
}

cmd_backup() {
  [[ "$DRY_RUN" -eq 1 ]] || use_docker
  step "Backup"
  local stamp dest
  stamp="$(date +%Y%m%d-%H%M%S)"
  dest="$BACKUP_DIR/$stamp"
  run sudo mkdir -p "$dest"
  run sudo chown "$USER" "$dest"

  # pg_dump inside the container, so no client version has to match the server.
  run_sh "${COMPOSE[*]} exec -T postgres pg_dump -U homelab -d homelab | gzip > '$dest/postgres.sql.gz'"
  ok "Database dumped"

  # The object store, through mc rather than the volume, so the backup is
  # readable without MinIO and survives a change of backend.
  run_sh "${COMPOSE[*]} run --rm --entrypoint sh minio-init -c '
    mc alias set b \"\$MINIO_ENDPOINT\" \"\$MINIO_ROOT_USER\" \"\$MINIO_ROOT_PASSWORD\" >/dev/null &&
    mc mirror --overwrite b/\$S3_BUCKET /backup' " || warn "Object store mirror skipped"

  # The gateway's profiles are the one thing here nobody can regenerate: a
  # tarball of the volume, taken through a throwaway container so no path on
  # the host has to know where docker keeps it.
  run_sh "docker run --rm -v homelab_gateway-data:/data:ro -v '$dest':/backup alpine \
    tar czf /backup/gateway-data.tar.gz -C /data ." || warn "Gateway profiles skipped"
  run cp "$ENV_FILE" "$dest/env"
  run chmod 600 "$dest/env"
  ok "Backed up to $dest"

  # Seven days is enough to notice a bad deploy and not enough to fill a 50 GB
  # boot volume with database dumps.
  run_sh "ls -1dt '$BACKUP_DIR'/*/ 2>/dev/null | tail -n +8 | xargs -r sudo rm -rf"
  ok "Kept the last 7"
}

# ═══ doctor ══════════════════════════════════════════════════════════════════

cmd_doctor() {
  [[ "$DRY_RUN" -eq 1 ]] || use_docker
  step "Doctor"
  local failures=0
  local domain; domain="${DOMAIN:-$(env_get CORS_ORIGIN | sed 's|https\?://||')}"

  check() {
    local label="$1"; shift
    if "$@" >/dev/null 2>&1; then ok "$label"; else warn "$label"; failures=$((failures+1)); fi
  }

  # An exited container is not a fault by itself: `migrate`, `minio-init` and
  # `registry-sync` are one-shots that are *supposed* to exit, and a doctor
  # that reports them as broken on every run teaches you to ignore it. What
  # matters is a non-zero exit.
  no_failed_containers() {
    local failed
    failed="$("${COMPOSE[@]}" ps -a --format '{{.Service}} {{.State}} {{.ExitCode}}' 2>/dev/null \
              | awk '$2 != "running" && $3 != "0" { print $1 }')"
    [[ -z "$failed" ]]
  }

  check "Docker daemon"          docker info
  check "No container has failed" no_failed_containers
  # Retried like the dashboard: a partial deploy (`homelab deploy api worker`)
  # runs doctor a second after `up`, before Nest is listening — three checks
  # failed that way on every partial deploy of 2026-10-03.
  check "API health (direct)"    curl -fsS -m 10 --retry 12 --retry-delay 5 --retry-all-errors http://127.0.0.1:3001/health
  # Retried: doctor runs seconds after `up -d`, and Next.js takes a few more
  # to listen — every deploy used to end "1 check failed" on this alone.
  check "Dashboard (direct)"     curl -fsS -m 10 --retry 6 --retry-delay 5 --retry-all-errors http://127.0.0.1:3000/
  check "nginx config"           sudo nginx -t

  if [[ -n "$domain" ]]; then
    check "https://$domain"                curl -fsS -m 15 "https://$domain/"
    check "https://$domain/api/health"     curl -fsS -m 15 --retry 6 --retry-delay 5 --retry-all-errors "https://$domain/api/health"
    # The auth mount is the thing the basePath move could break, and it breaks
    # as a 404 that reads like a login bug.
    check "Auth reachable at /api/auth"    bash -c "for _ in 1 2 3 4 5 6; do [ \"\$(curl -s -o /dev/null -w '%{http_code}' -m 15 https://$domain/api/auth/get-session)\" = 200 ] && exit 0; sleep 5; done; exit 1"
    # Checked in the configuration, not over the wire: the stream route is
    # behind the auth guard, so an unauthenticated request gets 401 and never
    # sees a content type at all. The old check therefore failed identically
    # whether buffering was configured correctly or not — an assertion that
    # cannot pass is worse than no assertion.
    # The OAuth callback, proved rather than assumed. This is the check that
    # would have caught the YouTube grant never completing: the lab reported
    # `https://host/credentials/oauth/callback` — derived from BETTER_AUTH_URL,
    # which production deliberately sets to the bare origin — while the route
    # lives under `/api`. Google was redirected to a 404 and nothing logged it.
    #
    # 401 is the pass. The callback route sits behind the auth guard, so an
    # unauthenticated curl gets 401 when it exists and 404 when it does not,
    # and those are exactly the two cases worth telling apart.
    check "OAuth callback resolves"        bash -c "[ \"\$(curl -s -o /dev/null -w '%{http_code}' -m 15 https://$domain/api/credentials/oauth/callback)\" != 404 ]"
    check "Job stream has buffering off"   sudo grep -q "proxy_buffering off" "$NGINX_SITE"
    check "HTTP redirects to HTTPS"        bash -c "[ \"\$(curl -s -o /dev/null -w '%{http_code}' -m 10 http://$domain/)\" = 301 ]"
    local expiry
    expiry="$(echo | openssl s_client -servername "$domain" -connect "$domain:443" 2>/dev/null \
              | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2 || true)"
    [[ -n "$expiry" ]] && ok "Certificate valid until $expiry"
  fi

  # Sign-up must be shut on a public host; this is the check that catches a
  # .env edit that reopened it.
  if [[ "$(env_get SIGNUP_ENABLED)" == "false" ]]; then ok "Sign-up closed"
  else warn "SIGNUP_ENABLED is not false — anyone who finds this host can create an account"; failures=$((failures+1)); fi

  [[ -n "$(env_get CREDENTIAL_MASTER_KEYS)" ]] \
    && ok "Credential vault key present" \
    || { warn "CREDENTIAL_MASTER_KEYS is empty — the vault cannot open"; failures=$((failures+1)); }

  # And that the value the API *reports* carries the proxy's prefix. The check
  # above proves the route exists; this proves the lab is telling providers
  # about that route rather than about the origin.
  local public_url; public_url="$(env_get API_PUBLIC_URL)"
  if [[ "$public_url" == */api ]]; then ok "API_PUBLIC_URL carries the /api prefix"
  else
    warn "API_PUBLIC_URL is '$public_url' — an OAuth callback built from it will 404, and the grant will never complete"
    failures=$((failures+1))
  fi

  # The worker can post an approval decision. A made-up approval id is the
  # probe: the guard runs before the handler, so 401 means the worker's token
  # is refused — every Discord click would be dropped — and 404 means it got
  # through to a lookup that found nothing, which is the pass.
  local internal; internal="$(env_get INTERNAL_API_TOKEN)"
  [[ -n "$internal" ]] || internal="$(env_get HOMELAB_API_KEY)"
  if [[ -z "$internal" ]]; then
    warn "INTERNAL_API_TOKEN is empty — Discord approvals cannot reach the API"; failures=$((failures+1))
  else
    check "Worker can post approval decisions" bash -c "[ \"\$(curl -s -o /dev/null -w '%{http_code}' -m 10 -X POST -H 'content-type: application/json' -H 'authorization: Bearer $internal' -d '{\"decision\":\"APPROVED\",\"reviewerId\":\"doctor\",\"reviewerName\":\"doctor\"}' http://127.0.0.1:3001/approvals/doctor-probe/decide-external)\" != 401 ]"
  fi

  # `stt.local` has its first model. `speaches` holds no model until one is
  # explicitly fetched — the `WHISPER__MODEL` this compose used to set was never
  # a field it read — so a fresh volume answers "Model ... is not installed
  # locally". `PRELOAD_MODELS` fetches it at container start; this says whether
  # it worked. (Nova herself hears on the phone, ADR 0040.)
  local stt_model; stt_model="$(env_get STT_MODEL)"
  [[ -n "$stt_model" ]] || stt_model="Systran/faster-whisper-tiny.en"
  if "${COMPOSE[@]}" exec -T stt python -c "
import json, sys, urllib.request
held = json.load(urllib.request.urlopen('http://localhost:8000/v1/models', timeout=10))
sys.exit(0 if any(m.get('id') == '$stt_model' for m in held.get('data', [])) else 1)
" >/dev/null 2>&1; then
    ok "The transcriber holds $stt_model"
  else
    warn "The transcriber does not hold $stt_model — stt.local will download it on first use (homelab logs stt)"
    failures=$((failures+1))
  fi

  # The gateway credential, if one is configured, points at a host this machine
  # must actually be able to reach.
  local gw
  gw="$("${COMPOSE[@]}" exec -T postgres psql -U homelab -d homelab -tAc \
        "select 1 from credential where type='api-wrapper' limit 1" 2>/dev/null || true)"
  [[ -n "${gw//[^0-9]/}" ]] && ok "An AI gateway credential is configured" \
                            || warn "No AI gateway credential yet — the API seeds one from GATEWAY_URL/GATEWAY_API_KEY on its next start"

  # The gateway container itself: answering, and reachable by name from the
  # containers that call it. Its accounts are the operator's business
  # (Settings → Gateway); an empty roster is not a failure here.
  # A just-recreated gateway takes a few seconds to load its pools, and the
  # doctor runs straight after the roll — so it is given a minute to answer.
  local gateway_up=0
  for _ in $(seq 1 12); do
    if "${COMPOSE[@]}" exec -T gateway curl -fsS http://127.0.0.1:8000/health >/dev/null 2>&1; then gateway_up=1; break; fi
    sleep 5
  done
  if [[ $gateway_up == 1 ]]; then
    ok "Gateway container answers /health"
  else
    warn "Gateway container does not answer /health (homelab logs gateway)"; failures=$((failures+1))
  fi
  if "${COMPOSE[@]}" exec -T housekeeper node -e "fetch('http://127.0.0.1:9000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    ok "Housekeeper answers (Settings → Storage → Reclaim)"
  else
    warn "Housekeeper is not answering — the Reclaim button will say so"; failures=$((failures+1))
  fi
  if "${COMPOSE[@]}" exec -T sandboxer node -e "fetch('http://127.0.0.1:9002/health',{headers:{authorization:'Bearer '+process.env.INTERNAL_API_TOKEN}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    ok "Sandboxer answers (Coding agents)"
  else
    warn "Sandboxer is not answering — the Claude Code and Codex nodes cannot run (homelab logs sandboxer)"; failures=$((failures+1))
  fi
  if [[ "$(docker network inspect homelab-sandboxes --format '{{.Internal}}' 2>/dev/null)" == "true" ]]; then
    ok "The sandbox network is internal (egress only through sandbox-egress)"
  else
    warn "homelab-sandboxes is missing or not internal — sandboxes could reach the host"; failures=$((failures+1))
  fi

  if [[ ",$(env_get HTTP_ALLOWED_HOSTS)," == *",gateway,"* ]]; then ok "HTTP_ALLOWED_HOSTS names gateway"
  else warn "HTTP_ALLOWED_HOSTS does not name gateway — every gateway node fails on the SSRF guard"; failures=$((failures+1)); fi
  # Nova's own voice containers, which tts.piper and stt.local reach through
  # the same guard. A deploy that parsed an older deploy.sh — bash reads this
  # file before `git pull` replaces it — backfills them only on the next run.
  local voice_host
  for voice_host in piper stt; do
    if [[ ",$(env_get HTTP_ALLOWED_HOSTS)," == *",$voice_host,"* ]]; then ok "HTTP_ALLOWED_HOSTS names $voice_host"
    else warn "HTTP_ALLOWED_HOSTS does not name $voice_host — its node fails on the SSRF guard (deploy again to backfill)"; failures=$((failures+1)); fi
  done

  # Indexes that agree with their tables. The Postgres image moved from musl to
  # glibc on the same volume, and every index on mixed-case text was built for
  # the other collation: a third of sign-in sessions were unfindable, and the
  # stats recorder's upsert, missing its own row, inserted one YouTube post 316
  # times. Both failures are silent, so this looks: an index lookup must find
  # every row a table scan finds, and no post may be recorded twice.
  local idx
  idx="$("${COMPOSE[@]}" exec -T postgres psql -q -U homelab -d homelab -tA <<'SQL' 2>/dev/null | tr '\n' ' '
set enable_seqscan = off; set enable_bitmapscan = off;
select count(*) filter (where not exists (select 1 from session b where b.token = a.token)) from (select token from session offset 0) a;
set enable_seqscan = on; set enable_indexscan = off; set enable_indexonlyscan = off;
select count(*) from (select 1 from published_post group by platform, "externalId" having count(*) > 1) x;
SQL
)"
  if [[ "$idx" == "0 0 " ]]; then ok "Indexes agree with their tables (sessions, published posts)"
  else warn "Indexes disagree with their tables (missed sessions, duplicated posts: $idx) — REINDEX; see CLAUDE.md"; failures=$((failures+1)); fi

  printf '\n'
  if [[ "$failures" -eq 0 ]]; then ok "Everything checks out"; else warn "$failures check(s) failed"; return 1; fi
}

# ═══ dispatch ════════════════════════════════════════════════════════════════

case "$COMMAND" in
  bootstrap) cmd_bootstrap ;;
  deploy)    cmd_deploy ;;
  restart)   cmd_restart ;;
  status)    cmd_status ;;
  logs)      cmd_logs ;;
  backup)    cmd_backup ;;
  doctor)    cmd_doctor ;;
  # `--help` in the first position never reaches the flag loop below the
  # argument parser, because that position is read as the command. Without
  # this, `homelab --help` died telling you to run `--help`.
  -h|--help) usage; exit 0 ;;
  *) die "Unknown command '$COMMAND'. Try --help." ;;
esac
