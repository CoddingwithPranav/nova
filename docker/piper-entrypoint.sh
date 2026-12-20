#!/bin/sh
# Start the voice server, then speak one short phrase in each voice.
#
# Piper loads a voice on first use, not at boot, and that load is not cheap
# inside a container: measured at ~4 s for the first Hindi request against
# ~0.35 s for every one after it. Without this, the first thing anyone hears
# Nova say arrives four seconds late, once, in a way that looks like the whole
# feature is slow rather than like a cold cache.
set -e

python -m piper.http_server \
  --host 0.0.0.0 --port 5000 \
  --data-dir /voices \
  --sentence-silence 0 \
  -m "${PIPER_DEFAULT_VOICE:-en_GB-alan-medium}" &
server=$!

# Wait for the server rather than sleeping a fixed amount: a fixed sleep is
# either too short on a loaded host or wasted time on an idle one.
until python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/info', timeout=2)" 2>/dev/null; do
  kill -0 "$server" 2>/dev/null || { echo "piper exited before it was ready" >&2; exit 1; }
  sleep 0.5
done

for voice in ${PIPER_WARM_VOICES:-en_GB-alan-medium hi_IN-pratham-medium}; do
  python - "$voice" <<'PY' || true
import json, sys, urllib.request
voice = sys.argv[1]
body = json.dumps({"text": "Ready.", "voice": voice}).encode()
req = urllib.request.Request("http://127.0.0.1:5000/synthesize", data=body,
                             headers={"Content-Type": "application/json"})
urllib.request.urlopen(req, timeout=120).read()
print(f"warmed {voice}", flush=True)
PY
done

wait "$server"
