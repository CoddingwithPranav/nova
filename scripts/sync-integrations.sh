#!/usr/bin/env bash
#
# Copy the integration keys from one lab to another.
#
# Settings → Integrations holds a dozen credentials that were tedious to obtain
# — Groq, Kaggle, Discord, the AI gateway, the stock-media providers. Retyping
# them into a fresh deployment is both slow and the sort of thing that ends
# with one key subtly wrong. This lifts them over the wire instead, using the
# lab's own export/import endpoints.
#
#   ./scripts/sync-integrations.sh                       # local → the server
#   ./scripts/sync-integrations.sh --from A --to B       # anywhere → anywhere
#
# To bring the server's whole Settings page — lab settings too — down to a
# laptop, `pnpm settings:pull` is simpler: no password, and it backs up first.
#
# The document is fetched *with secrets*, so it is never written to a file that
# outlives the run: it lives in a 0600 temp file the script removes on exit,
# including on failure.
set -euo pipefail

FROM_URL="${FROM_URL:-http://localhost:3001}"
TO_URL="${TO_URL:-https://nova.example.com/api}"
MODE="merge"
ASSUME_YES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from) FROM_URL="$2"; shift 2 ;;
    --to)   TO_URL="$2"; shift 2 ;;
    # `merge` fills gaps and never blanks a working key. `overwrite` replaces
    # values that already exist — which is what you want when the source is
    # authoritative and the target has a half-configured credential.
    --overwrite) MODE="overwrite"; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'Unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

FROM_URL="${FROM_URL%/}"; TO_URL="${TO_URL%/}"

WORK="$(mktemp -d)"
chmod 700 "$WORK"
# Cleans up on success, on error and on Ctrl-C alike — the file in here holds
# every API key the source lab has.
trap 'rm -rf "$WORK"' EXIT INT TERM

die()  { printf '\n  ✗ %s\n\n' "$*" >&2; exit 1; }
ok()   { printf '  ✓ %s\n' "$*"; }

# Signs in and keeps the session cookie in a jar. Better Auth issues an opaque
# session cookie, not a JWT, so there is no token to pass as a header.
sign_in() {
  local label="$1" base="$2" jar="$3" email password code
  printf '\n  %s — %s\n' "$label" "$base"
  read -rp "    email: " email
  read -rsp "    password: " password; printf '\n'
  code="$(curl -s -o "$WORK/signin.json" -w '%{http_code}' \
    -c "$jar" -X POST "$base/auth/sign-in/email" \
    -H 'Content-Type: application/json' \
    --data "$(printf '{"email":%s,"password":%s}' \
              "$(printf '%s' "$email" | jq -Rs .)" \
              "$(printf '%s' "$password" | jq -Rs .)")" || echo 000)"
  [[ "$code" == "200" ]] || die "Sign-in to $base failed (HTTP $code). $(head -c 200 "$WORK/signin.json")"
  ok "Signed in to $base"
}

command -v jq >/dev/null || die "jq is required."

printf '\n  Integration keys: %s  →  %s   (%s)\n' "$FROM_URL" "$TO_URL" "$MODE"

sign_in "Source" "$FROM_URL" "$WORK/from.jar"
sign_in "Target" "$TO_URL"   "$WORK/to.jar"

# ── Export ───────────────────────────────────────────────────────────────────
curl -fsS -b "$WORK/from.jar" -X POST "$FROM_URL/settings/export" \
  -H 'Content-Type: application/json' -d '{"includeSecrets":true}' \
  -o "$WORK/settings.json" || die "Export failed."
chmod 600 "$WORK/settings.json"

count="$(jq '.credentials | length' "$WORK/settings.json")"
[[ "$count" -gt 0 ]] || die "The source lab has no credentials to copy."
jq -r '.credentials[] | "    \(.type)  \(.name)"' "$WORK/settings.json"
ok "Exported $count credential(s), with secrets"

# ── Dry run ──────────────────────────────────────────────────────────────────
# Always, and always shown. An import that silently overwrote a working key
# would be discovered by a failing workflow, not by this script.
jq --arg mode "$MODE" \
   '{document: ., mode: $mode, dryRun: true}' "$WORK/settings.json" > "$WORK/dry.json"
curl -fsS -b "$WORK/to.jar" -X POST "$TO_URL/settings/import" \
  -H 'Content-Type: application/json' --data-binary "@$WORK/dry.json" \
  -o "$WORK/dry-report.json" || die "Dry-run import failed."

printf '\n  Would apply:\n'
jq -r '.outcomes[] | "    \(.action | ascii_upcase)  \(.type)  \(.name)\(if .reason then "  — " + .reason else "" end)"' \
  "$WORK/dry-report.json"
jq -r '"\n    create \(.created)   update \(.updated)   skip \(.skipped)   invalid \(.invalid)"' \
  "$WORK/dry-report.json"

if [[ "$ASSUME_YES" -ne 1 ]]; then
  printf '\n  Apply to %s? [y/N] ' "$TO_URL"
  read -r reply
  [[ "$reply" =~ ^[Yy]$ ]] || { printf '  Nothing was changed.\n\n'; exit 0; }
fi

# ── Apply ────────────────────────────────────────────────────────────────────
jq --arg mode "$MODE" \
   '{document: ., mode: $mode, dryRun: false}' "$WORK/settings.json" > "$WORK/apply.json"
curl -fsS -b "$WORK/to.jar" -X POST "$TO_URL/settings/import" \
  -H 'Content-Type: application/json' --data-binary "@$WORK/apply.json" \
  -o "$WORK/report.json" || die "Import failed."

jq -r '"\n  Applied: create \(.created)   update \(.updated)   skip \(.skipped)   invalid \(.invalid)\n"' \
  "$WORK/report.json"

cat <<'NOTE'
  Two things the copy cannot carry:

  • Pool slots. `poolSlots` is a property of the machine, not the key — the
    number of concurrent runs that account may hold. Check them on the target.
  • The AI gateway's base URL. The source lab reached it on 127.0.0.1:8000;
    the server must reach it at its tunnel hostname. Fix that credential's
    base URL by hand after importing.

NOTE
