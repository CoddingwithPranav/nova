"""The gateway's own operator surface, under `/admin`.

Not a wrapper and not a provider: this is how the lab's dashboard reads which
accounts exist, imports sessions from an operator's desktop, and opens one of
the gateway's browsers for a person to sign in through (`core.display`).
Every route takes the same `WRAPPER_API_KEY` the wrappers do; the VNC socket
additionally wants the per-session token, which the lab never shows a browser.
"""

from .nova import page_router as nova_page_router
from .nova import router as nova_router
from .routes import router, ws_router

__all__ = ["nova_page_router", "nova_router", "router", "ws_router"]
