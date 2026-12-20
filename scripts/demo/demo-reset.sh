#!/usr/bin/env bash
# Public demo reset (nova-demo.example.com).
#
#   demo-reset.sh snapshot   save the current database + files as the "golden" state
#   demo-reset.sh restore    put the golden state back (the nightly timer runs this)
#
# The golden state is taken once the demo is set up: seeded, and the Google
# account signed into Antigravity by the operator. Restoring it every night
# undoes whatever visitors changed, while the gateway volume — the signed-in
# browser session — is never touched.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/nova-demo}"
STATE_DIR="${STATE_DIR:-/var/lib/nova-demo}"
PROJECT="${PROJECT:-nova-demo}"
COMPOSE=(docker compose -p "$PROJECT" --env-file "$APP_DIR/.env" -f "$APP_DIR/docker/compose.yml" -f "$APP_DIR/docker/compose.demo.yml")
FILES_VOLUME="${PROJECT}_artifacts"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }

snapshot() {
  install -d -m 700 "$STATE_DIR"
  log "dumping database"
  "${COMPOSE[@]}" exec -T postgres pg_dump -U homelab -d homelab -Fc > "$STATE_DIR/golden.dump.tmp"
  mv "$STATE_DIR/golden.dump.tmp" "$STATE_DIR/golden.dump"
  log "archiving files"
  docker run --rm -v "$FILES_VOLUME:/data:ro" -v "$STATE_DIR:/backup" busybox \
    tar czf /backup/files.tgz.tmp -C /data .
  mv "$STATE_DIR/files.tgz.tmp" "$STATE_DIR/files.tgz"
  chmod 600 "$STATE_DIR"/golden.dump "$STATE_DIR"/files.tgz
  log "golden state saved in $STATE_DIR"
}

restore() {
  [[ -s "$STATE_DIR/golden.dump" && -s "$STATE_DIR/files.tgz" ]] || { log "no golden state; run snapshot first"; exit 1; }
  log "stopping app containers"
  "${COMPOSE[@]}" stop dashboard api worker
  log "restoring database"
  "${COMPOSE[@]}" exec -T postgres psql -q -U homelab -d homelab \
    -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'
  "${COMPOSE[@]}" exec -T postgres pg_restore -U homelab -d homelab --no-owner < "$STATE_DIR/golden.dump"
  log "restoring files"
  docker run --rm -v "$FILES_VOLUME:/data" -v "$STATE_DIR:/backup:ro" busybox \
    sh -c 'find /data -mindepth 1 -delete && tar xzf /backup/files.tgz -C /data'
  log "clearing queues and demo quotas"
  "${COMPOSE[@]}" exec -T redis redis-cli FLUSHALL >/dev/null
  log "starting app containers"
  "${COMPOSE[@]}" up -d api worker dashboard
  for _ in $(seq 1 60); do
    if curl -fsS -m 5 http://127.0.0.1:3001/health >/dev/null 2>&1; then log "restored; API healthy"; return 0; fi
    sleep 5
  done
  log "API did not come back healthy"; exit 1
}

case "${1:-}" in
  snapshot) snapshot ;;
  restore) restore ;;
  *) echo "usage: $0 snapshot|restore" >&2; exit 2 ;;
esac
