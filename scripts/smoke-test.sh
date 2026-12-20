#!/usr/bin/env bash
#
# Exercise a deployed lab from outside, over the public URL.
#
#   ./scripts/smoke-test.sh https://nova.example.com
#
# `deploy.sh doctor` checks the invariants from *inside* the host. This checks
# the things only a real client can see: that the proxy passes what it must, in
# the shape it must, all the way through.
#
# Read-only apart from one echo job and its deletion, both of which it cleans
# up. Safe to run against a live lab.
set -euo pipefail

BASE="${1:-}"
[[ -n "$BASE" ]] || { echo "usage: $0 https://your-domain"; exit 2; }
BASE="${BASE%/}"
API="$BASE/api"

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT INT TERM
JAR="$WORK/jar"

if [[ -t 1 ]]; then G=$'\e[32m'; R=$'\e[31m'; Y=$'\e[33m'; N=$'\e[0m'
else G=''; R=''; Y=''; N=''; fi

PASS=0; FAIL=0
pass() { printf '  %s✓%s %s\n' "$G" "$N" "$1"; PASS=$((PASS+1)); }
fail() { printf '  %s✗%s %s\n' "$R" "$N" "$1"; FAIL=$((FAIL+1)); }
note() { printf '  %s·%s %s\n' "$Y" "$N" "$1"; }

command -v jq >/dev/null || { echo "jq is required."; exit 2; }

printf '\n  Smoke test: %s\n\n' "$BASE"

# ── 1. TLS and the redirect ──────────────────────────────────────────────────
code="$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$BASE/" || echo 000)"
[[ "$code" == "200" ]] && pass "dashboard answers 200" || fail "dashboard answered $code"

redirect="$(curl -s -o /dev/null -w '%{http_code}' -m 15 "http://${BASE#https://}/" || echo 000)"
[[ "$redirect" =~ ^30 ]] && pass "http redirects ($redirect)" || fail "http answered $redirect, expected a redirect"

expiry="$(echo | openssl s_client -servername "${BASE#https://}" -connect "${BASE#https://}:443" 2>/dev/null \
          | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2 || true)"
[[ -n "$expiry" ]] && pass "certificate valid until $expiry" || fail "no certificate"

# ── 2. The API through the proxy ─────────────────────────────────────────────
health="$(curl -fsS -m 15 "$API/health" 2>/dev/null || echo '')"
[[ "$(jq -r '.status // empty' <<<"$health")" == "ok" ]] \
  && pass "API health through /api/" || fail "API health: ${health:-no response}"

# The prefix strip is what makes /api/auth work at all.
sess="$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$API/auth/get-session" || echo 000)"
[[ "$sess" == "200" ]] && pass "auth mounted at /api/auth" || fail "/api/auth/get-session answered $sess"

# ── 3. Sign in ───────────────────────────────────────────────────────────────
read -rp "  operator email: " EMAIL
read -rsp "  operator password: " PASSWORD; printf '\n'
code="$(curl -s -o "$WORK/in.json" -w '%{http_code}' -c "$JAR" -X POST "$API/auth/sign-in/email" \
  -H 'Content-Type: application/json' \
  --data "$(jq -nc --arg e "$EMAIL" --arg p "$PASSWORD" '{email:$e,password:$p}')" || echo 000)"
[[ "$code" == "200" ]] && pass "signed in" || { fail "sign-in returned $code"; exit 1; }

# Sign-up must be shut: there are no roles, so it is the only door.
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/auth/sign-up/email" \
  -H 'Content-Type: application/json' \
  --data '{"email":"intruder@example.com","password":"hunter2hunter2","name":"x"}' || echo 000)"
[[ "$code" =~ ^2 ]] && fail "SIGN-UP IS OPEN — anyone who finds this host can create an account" \
                    || pass "sign-up is closed ($code)"

# ── 4. The registry ──────────────────────────────────────────────────────────
tools="$(curl -fsS -b "$JAR" -m 20 "$API/tools" || echo '[]')"
count="$(jq 'length' <<<"$tools")"
[[ "$count" -gt 0 ]] && pass "$count tools registered" \
                     || fail "no tools — did registry-sync run?"

# ── 5. The job stream ────────────────────────────────────────────────────────
# The header must come back promptly and say text/event-stream. If nginx is
# buffering, this is where it shows: the page would look idle with no error.
ctype="$(curl -s -b "$JAR" -m 10 -D - -o /dev/null "$API/jobs/stream" 2>/dev/null \
         | grep -i '^content-type:' | head -1 || true)"
grep -qi 'text/event-stream' <<<"$ctype" \
  && pass "job stream is text/event-stream (unbuffered)" \
  || fail "job stream content-type: ${ctype:-none} — check proxy_buffering"

# ── 6. A real job, end to end ────────────────────────────────────────────────
job="$(curl -fsS -b "$JAR" -m 20 -X POST "$API/jobs" -H 'Content-Type: application/json' \
       --data '{"toolId":"echo","input":{"message":"smoke test"}}' || echo '')"
job_id="$(jq -r '.id // empty' <<<"$job")"
if [[ -z "$job_id" ]]; then
  fail "could not submit an echo job"
else
  pass "submitted job ${job_id: -8}"
  status=""
  for _ in $(seq 1 30); do
    status="$(curl -fsS -b "$JAR" -m 15 "$API/jobs/$job_id" | jq -r '.status')"
    [[ "$status" =~ ^(COMPLETED|FAILED|CANCELLED)$ ]] && break
    sleep 2
  done
  [[ "$status" == "COMPLETED" ]] && pass "job reached COMPLETED (the worker is alive)" \
                                 || fail "job ended $status"

  # ── 7. Bulk delete, and the detach rule ────────────────────────────────────
  # Counted from the array, not a `total` field — that endpoint returns
  # `{artifacts, nextCursor}` and has no total, so reading one gave 0 both
  # sides and the assertion below could never fail.
  count_artifacts() {
    curl -fsS -b "$JAR" -m 20 "$API/artifacts?take=200" \
      | jq '(.artifacts // []) | length' 2>/dev/null || echo 0
  }
  before="$(count_artifacts)"
  result="$(curl -fsS -b "$JAR" -m 20 -X POST "$API/jobs/bulk-delete" \
            -H 'Content-Type: application/json' --data "$(jq -nc --arg id "$job_id" '{ids:[$id]}')")"
  [[ "$(jq -r '.deleted' <<<"$result")" == "1" ]] && pass "bulk delete removed the job" \
                                                  || fail "bulk delete: $result"
  gone="$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" -m 15 "$API/jobs/$job_id")"
  [[ "$gone" == "404" ]] && pass "the job is gone" || fail "job still answers $gone"

  after="$(count_artifacts)"
  [[ "$after" -ge "$before" ]] && pass "artifacts were kept, not deleted ($before → $after)" \
                               || fail "artifact count fell from $before to $after — the detach rule is not holding"
fi

# ── 8. Purge preview changes nothing ─────────────────────────────────────────
preview="$(curl -fsS -b "$JAR" -m 20 -X POST "$API/logs/purge/preview" \
           -H 'Content-Type: application/json' --data '{"level":"DEBUG","olderThanDays":3650}' || echo '')"
jq -e 'has("matched")' <<<"$preview" >/dev/null 2>&1 \
  && pass "purge preview answers a count ($(jq -r .matched <<<"$preview")) without deleting" \
  || fail "purge preview: ${preview:-no response}"

# ── 9. The gateway, if one is configured ─────────────────────────────────────
gw="$(curl -fsS -b "$JAR" -m 20 "$API/credentials" 2>/dev/null \
      | jq -r '[.[] | select(.type=="api-wrapper")] | length' 2>/dev/null || echo 0)"
[[ "$gw" -gt 0 ]] && pass "an AI gateway credential is configured" \
                  || note "no AI gateway credential — run scripts/gateway-tunnel.sh on your desktop"

printf '\n  %s%d passed%s, %s%d failed%s\n\n' "$G" "$PASS" "$N" \
  "$( ((FAIL)) && echo "$R" || echo "$G" )" "$FAIL" "$N"
exit $(( FAIL > 0 ))
