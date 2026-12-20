#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# Nova Browser drives the machine's own Firefox (docs/gateway-browser.md).
if ! command -v nova-browser >/dev/null 2>&1 && ! command -v firefox-esr >/dev/null 2>&1 && ! command -v firefox >/dev/null 2>&1; then
  echo "Nova Browser needs Firefox: install firefox (or firefox-esr) first." >&2
  exit 1
fi

if command -v uv >/dev/null 2>&1; then
  exec uv run homelab-gateway "$@"
fi

python3 -m venv .venv
.venv/bin/python -m pip install --quiet --upgrade pip
.venv/bin/python -m pip install --quiet -e .
exec .venv/bin/homelab-gateway "$@"
