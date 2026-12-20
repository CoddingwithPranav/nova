import argparse
import faulthandler
import os
import signal
import sys
from pathlib import Path

import uvicorn

from .openapi import write_openapi

PROJECT_ROOT = Path(__file__).resolve().parents[2]


def export_openapi() -> None:
    write_openapi(PROJECT_ROOT / "openapi.json")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Run every API wrapper behind one gateway"
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    # `docker kill -s USR1 <gateway>` prints every thread's stack to the log:
    # a hang with no process to look at (a probe that never launched its
    # browser, 2026-09-28) is otherwise invisible from outside.
    faulthandler.register(signal.SIGUSR1, all_threads=True)

    # The committed document is refreshed on every start so it never drifts
    # from the routes - unless this checkout is read-only, as it is inside the
    # gateway container, where the document is whatever was committed.
    try:
        export_openapi()
    except OSError as exc:
        print(f"openapi.json not refreshed ({exc}); serving the committed copy")
    uvicorn.run(
        "gateway.main:app",
        host=args.host,
        port=args.port,
        # A chat reply is finished and saved even after its caller leaves, so an
        # in-flight one would otherwise hold a restart for its full timeout.
        timeout_graceful_shutdown=30,
    )
    # The server has drained by now. Leave without joining the worker threads
    # `asyncio.to_thread` started: one blocked on a browser or a cookie jar
    # kept a stopped gateway's container up and answering nothing for minutes,
    # which `restart: unless-stopped` cannot see (2026-09-28).
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(0)
