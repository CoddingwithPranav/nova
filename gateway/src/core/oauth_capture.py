"""Catching an OAuth redirect that Google can only send to `localhost`.

Google's Antigravity client fixes its redirect at
`http://localhost:51121/oauth-callback` — not configurable, not negotiable.
On a deployed lab that means the redirect can only be caught on the machine
the browser is running on, and the browser that matters here is the one *this
container* shows over noVNC. So this listener binds that port beside it and
keeps the raw URL.

**Capture only — it never exchanges anything.** The `state` in that URL
belongs to whoever started the login (the home lab, through its own PKCE
verifier), and the code is single-use: spending it here would leave the lab
holding a login it can never complete. The wrapper's own broker
(`wrappers/antigravity/oauth.py`) is the one that exchanges, for logins it
started itself; this one hands the URL back untouched.

Binding is best-effort for the same reason the broker's is: the port is fixed
by the OAuth client, so the CLI, a second gateway, or the broker mid-login may
hold it. A capture that cannot bind still shows the consent page — the
operator falls back to pasting the URL, which is the route that worked before
any of this existed.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Final
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)

CALLBACK_PORT: Final = 51121
CALLBACK_PATH: Final = "/oauth-callback"

PAGE: Final = (
    '<!doctype html><meta charset="utf-8"><title>{title}</title>'
    '<body style="font:16px system-ui;padding:3rem;max-width:34rem">'
    '<h1 style="font-size:1.4rem">{title}</h1><p style="color:#667067">{detail}</p>'
)


class OAuthCapture:
    """A one-shot listener on the OAuth callback port.

    `captured` holds the first callback URL that arrives and nothing after it:
    a retry, a refresh of the landing page, or a second consent must not
    overwrite a code the caller may already be exchanging.
    """

    def __init__(self, *, port: int = CALLBACK_PORT) -> None:
        self.port = port
        self.captured: str | None = None
        self.bound = False
        self._server: asyncio.AbstractServer | None = None

    async def start(self) -> bool:
        """Bind the port. False when something else holds it — not an error."""
        if self._server is not None:
            return True
        try:
            self._server = await asyncio.start_server(self._serve, host="127.0.0.1", port=self.port)
        except OSError as exc:
            logger.info(f"OAuth capture could not bind 127.0.0.1:{self.port} ({exc}); the paste route still works")
            self._server = None
            self.bound = False
            return False
        self.bound = True
        logger.info(f"OAuth capture listening on 127.0.0.1:{self.port}")
        return True

    async def stop(self) -> None:
        server, self._server = self._server, None
        self.bound = False
        if server is not None:
            server.close()

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            request_line = await asyncio.wait_for(reader.readline(), timeout=10)
            # Drain the headers; the query string is all this needs.
            while True:
                line = await asyncio.wait_for(reader.readline(), timeout=10)
                if line in (b"\r\n", b"\n", b""):
                    break
            parts = request_line.decode("latin1").split(" ")
            target = parts[1] if len(parts) > 1 else "/"
            if urlsplit(target).path != CALLBACK_PATH:
                await self._respond(writer, 404, "Not found", "Only the OAuth callback lives here.")
                return
            if self.captured is None:
                # The absolute form, because the caller matches on the query
                # and `localhost` is the only host Google will ever send to.
                self.captured = f"http://localhost:{self.port}{target}"
                logger.info("OAuth capture took a callback")
            await self._respond(
                writer,
                200,
                "Signed in",
                "You can close this tab and go back to the lab.",
            )
        except (TimeoutError, ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()

    async def _respond(self, writer: asyncio.StreamWriter, status: int, title: str, detail: str) -> None:
        body = PAGE.format(title=title, detail=detail).encode()
        reason = {200: "OK", 404: "Not Found"}.get(status, "OK")
        head = (
            f"HTTP/1.1 {status} {reason}\r\n"
            "Content-Type: text/html; charset=utf-8\r\n"
            f"Content-Length: {len(body)}\r\n"
            "Connection: close\r\n\r\n"
        ).encode()
        writer.write(head + body)
        try:
            await writer.drain()
        except ConnectionError:
            pass
