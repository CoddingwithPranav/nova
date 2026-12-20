#!/usr/bin/env bash
# Copy the deployed lab's Settings — integrations and every lab setting — into
# the local lab, so something can be tested locally against the real setup.
#
#   pnpm settings:pull              # dry run, then asks before applying
#   pnpm settings:pull --yes        # apply without asking
#   pnpm settings:pull --overwrite  # replace what is already set locally
#   pnpm settings:pull --keep-file /path/settings.json
#
# No password: the export runs *on the server*, over ssh, with the server's own
# INTERNAL_API_TOKEN, and the import runs against the local API with the local
# one (both routes are `@Internal()`). The file carries live API keys, so it
# lives in a 0600 temp dir that is removed on exit unless --keep-file says
# otherwise.
#
# The local import takes a backup of the local settings first, so a pull can
# be undone from Settings → Backup. `api-wrapper` is left alone: the server's
# gateway URL (http://gateway:8000) means nothing on a laptop.
set -euo pipefail

host="${DEPLOY_HOST:-ubuntu@nova.example.com}"
key="${DEPLOY_KEY:-$HOME/.ssh/nova.key}"
local_api="${LOCAL_API_URL:-http://localhost:3001}"
mode=merge
yes=false
keep=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes|-y) yes=true ;;
    --overwrite) mode=overwrite ;;
    --keep-file) keep="$2"; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

root="$(cd "$(dirname "$0")/.." && pwd)"
token="$(grep -E '^INTERNAL_API_TOKEN=' "$root/.env" | head -1 | cut -d= -f2- | tr -d '"'"'")"
[[ -n "$token" ]] || { echo "No INTERNAL_API_TOKEN in $root/.env — run pnpm tools:init" >&2; exit 1; }
curl -fsS -m 5 "$local_api/health" >/dev/null || { echo "The local API is not answering at $local_api — start it with pnpm dev" >&2; exit 1; }

work="$(mktemp -d)"
chmod 700 "$work"
trap 'rm -rf "$work"' EXIT
file="$work/settings.json"
umask 077

echo "→ exporting from $host"
ssh -i "$key" -o ConnectTimeout=15 "$host" \
  'docker exec homelab-api-1 node -e "
    fetch(\"http://localhost:\" + (process.env.PORT || 3001) + \"/settings/export\", {
      method: \"POST\",
      headers: { authorization: \"Bearer \" + process.env.INTERNAL_API_TOKEN, \"content-type\": \"application/json\" },
      body: JSON.stringify({ includeSecrets: true }),
    }).then(async (r) => { if (!r.ok) { console.error(r.status, await r.text()); process.exit(1); } process.stdout.write(await r.text()); })
  "' > "$file"

node -e '
  const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  console.log(`  ${d.credentials.length} integrations, settings: ${Object.keys(d.labSettings || {}).join(", ") || "none set"}`);
' "$file"

run_import() {
  local dry="$1"
  node -e '
    const [file, mode, dry] = process.argv.slice(1);
    const document = JSON.parse(require("fs").readFileSync(file, "utf8"));
    fetch(process.env.LOCAL_API + "/settings/import", {
      method: "POST",
      headers: { authorization: "Bearer " + process.env.TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ document, mode, dryRun: dry === "true", excludeTypes: ["api-wrapper"] }),
    }).then(async (r) => {
      const body = await r.json().catch(() => null);
      if (!r.ok) { console.error(r.status, JSON.stringify(body)); process.exit(1); }
      const verb = body.dryRun ? "would be" : "were";
      console.log(`  integrations: ${body.created} ${verb} added, ${body.updated} updated, ${body.skipped} left alone, ${body.invalid} invalid`);
      for (const o of body.outcomes.filter((o) => o.action === "invalid")) console.log(`    ! ${o.type}/${o.name}: ${o.reason}`);
      for (const s of body.settings) console.log(`  setting ${s.section}: ${s.action}${s.reason ? " — " + s.reason : ""}`);
      if (body.droppedRefs.length) console.log(`  ${body.droppedRefs.length} per-channel setting(s) name an account this lab lacks: ${body.droppedRefs.join(", ")}`);
      if (body.snapshotId) console.log(`  the local settings from before were saved as backup ${body.snapshotId}`);
    });
  ' "$file" "$mode" "$dry"
}
export LOCAL_API="$local_api" TOKEN="$token"

echo "→ dry run against $local_api ($mode)"
run_import true

if [[ "$yes" != true ]]; then
  read -rp "Apply? [y/N] " answer
  [[ "$answer" =~ ^[Yy] ]] || { echo "Nothing applied."; exit 0; }
fi

echo "→ applying"
run_import false

if [[ -n "$keep" ]]; then
  cp "$file" "$keep"
  chmod 600 "$keep"
  echo "  kept the export at $keep (it holds API keys)"
fi

echo
echo "Connected accounts (YouTube, Meta, TikTok, Drive) never carry tokens — they are"
echo "bound to the server's address. Press Connect on them locally if a test needs one."
