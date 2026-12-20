#!/usr/bin/env bash
# Run a `homelab` subcommand on the deployed lab from this machine.
#   pnpm remote deploy | status | logs | restart | doctor | backup
# Pushes the current branch first for `deploy`, since deploy.sh pulls with
# --ff-only. Override the target with DEPLOY_HOST / DEPLOY_KEY.
set -euo pipefail
host="${DEPLOY_HOST:-ubuntu@nova.example.com}"
key="${DEPLOY_KEY:-$HOME/.ssh/nova.key}"
cmd="${1:-deploy}"; shift || true
[[ "$cmd" == deploy ]] && git push
exec ssh -i "$key" -o ConnectTimeout=15 -t "$host" "homelab $cmd $*"
