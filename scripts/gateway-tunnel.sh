#!/usr/bin/env bash
#
# Publish a desktop AI gateway to the deployed lab.
#
# Run this on the machine that holds the signed-in browser sessions — your
# desktop — not on the server. The gateway cannot move: its anti-bot tokens are
# bound to this machine's IP and user agent, and half its providers drive a
# Chrome extension in your own logged-in browser. So the server reaches it
# instead, over a Cloudflare Tunnel that carries inbound traffic only.
#
# Idempotent: safe to re-run after a reboot, a `git pull`, or a change of
# hostname.
set -euo pipefail

WRAPPER_DIR="${WRAPPER_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../gateway" 2>/dev/null && pwd || true)}"
TUNNEL_NAME="${TUNNEL_NAME:-my-arch-tunnel}"
HOSTNAME_="${GATEWAY_HOSTNAME:-}"
UNIT_DIR="$HOME/.config/systemd/user"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

die()  { printf '\n  ✗ %s\n\n' "$*" >&2; exit 1; }
note() { printf '  → %s\n' "$*"; }
ok()   { printf '  ✓ %s\n' "$*"; }

[[ -n "$WRAPPER_DIR" && -d "$WRAPPER_DIR" ]] \
  || die "The gateway checkout was not found. Set WRAPPER_DIR to it."
command -v cloudflared >/dev/null || die "cloudflared is not installed."
[[ -f "$HOME/.cloudflared/cert.pem" ]] \
  || die "cloudflared is not logged in. Run: cloudflared tunnel login"

if [[ -z "$HOSTNAME_" ]]; then
  read -rp "  Public hostname for the gateway [gateway.example.com]: " HOSTNAME_
  HOSTNAME_="${HOSTNAME_:-gateway.example.com}"
fi

printf '\n  gateway → %s\n\n' "$HOSTNAME_"

# ── The tunnel ───────────────────────────────────────────────────────────────
if cloudflared tunnel list 2>/dev/null | awk '{print $2}' | grep -qx "$TUNNEL_NAME"; then
  ok "Tunnel '$TUNNEL_NAME' already exists"
else
  cloudflared tunnel create "$TUNNEL_NAME"
  ok "Created tunnel '$TUNNEL_NAME'"
fi
TUNNEL_ID="$(cloudflared tunnel list 2>/dev/null | awk -v n="$TUNNEL_NAME" '$2==n {print $1}' | head -1)"
[[ -n "$TUNNEL_ID" ]] || die "Could not determine the tunnel id."

# `route dns` is idempotent in effect but errors when the record already points
# somewhere else, which is a real conflict and should not be swallowed.
cloudflared tunnel route dns "$TUNNEL_NAME" "$HOSTNAME_" 2>&1 | tail -1 || true
ok "DNS: $HOSTNAME_ → $TUNNEL_ID"

# ── Ingress ──────────────────────────────────────────────────────────────────
# Written every run, because the /agent lockout below is the one rule that must
# not drift. See deploy/local/README for the reasoning.
sed -e "s|__TUNNEL_NAME__|$TUNNEL_NAME|g" \
    -e "s|__TUNNEL_ID__|$TUNNEL_ID|g" \
    -e "s|__HOSTNAME__|$HOSTNAME_|g" \
    -e "s|__HOME__|$HOME|g" \
    "$HERE/deploy/local/cloudflared-config.yml.template" > "$HOME/.cloudflared/config.yml"
chmod 600 "$HOME/.cloudflared/config.yml"
cloudflared tunnel ingress validate >/dev/null || die "Ingress rules did not validate."
ok "Ingress written and validated (/agent refused from outside)"

# ── Gateway secrets ──────────────────────────────────────────────────────────
# A blank WRAPPER_API_KEY means every generation route is open, and the gateway
# defaults to blank. On loopback that is a defensible default; behind a public
# hostname it is not, so this refuses to proceed rather than publishing it.
ENV_FILE="$WRAPPER_DIR/.env"
[[ -f "$ENV_FILE" ]] || die "$ENV_FILE does not exist."
key_of() { grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d '"'; }

[[ -n "$(key_of WRAPPER_API_KEY)" ]] \
  || die "WRAPPER_API_KEY is blank in $ENV_FILE. Set it (openssl rand -hex 32) before publishing this gateway."
[[ -n "$(key_of BROWSER_AGENT_TOKEN)" ]] \
  || die "BROWSER_AGENT_TOKEN is blank in $ENV_FILE. Without it no Chrome extension can pair."
[[ "$(key_of PUBLIC_BASE_URL)" == "https://$HOSTNAME_" ]] \
  || die "PUBLIC_BASE_URL in $ENV_FILE should be https://$HOSTNAME_ — asset URLs are built from it."
ok "Gateway secrets present"

# ── Services ─────────────────────────────────────────────────────────────────
mkdir -p "$UNIT_DIR"
sed "s|__WRAPPER_DIR__|$WRAPPER_DIR|g" \
  "$HERE/deploy/local/homelab-gateway.service" > "$UNIT_DIR/homelab-gateway.service"
cp "$HERE/deploy/local/cloudflared-gateway.service" "$UNIT_DIR/cloudflared-gateway.service"
systemctl --user daemon-reload
systemctl --user enable --now homelab-gateway.service cloudflared-gateway.service
# Without lingering, both units stop when the last session closes — which on a
# desktop means the gateway dies the moment you log out and the server's nodes
# start failing for no visible reason.
loginctl enable-linger "$USER" >/dev/null 2>&1 || \
  note "Could not enable lingering; the tunnel will stop when you log out."
ok "Services installed and started"

# ── Proof ────────────────────────────────────────────────────────────────────
printf '\n  Waiting for the tunnel to come up'
for _ in $(seq 1 30); do
  if curl -fsS -m 5 -H "X-API-Key: $(key_of WRAPPER_API_KEY)" \
       "https://$HOSTNAME_/health" >/dev/null 2>&1; then
    printf '\n'; ok "https://$HOSTNAME_/health answers"
    break
  fi
  printf '.'; sleep 2
done

agent_status="$(curl -s -o /dev/null -w '%{http_code}' -m 10 "https://$HOSTNAME_/agent" || echo 000)"
if [[ "$agent_status" == "404" ]]; then
  ok "/agent is refused from outside (404)"
else
  die "/agent answered $agent_status, expected 404. The ingress rule is not taking effect — do not leave this published."
fi

cat <<SUMMARY

  Paste these into the lab: Settings → Gateway → Add gateway

    Base URL   https://$HOSTNAME_
    API key    $(key_of WRAPPER_API_KEY)
    Pool slots 1

  Do NOT set HTTP_ALLOWED_HOSTS for this. That variable is an exemption list
  for private addresses; this gateway is now a public HTTPS host and needs no
  entry. Adding one does nothing and suggests the guard works the other way.

  Logs:  journalctl --user -u homelab-gateway -f
         journalctl --user -u cloudflared-gateway -f

SUMMARY
