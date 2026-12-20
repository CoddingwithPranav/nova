"""Studio's own JSON API without a browser - the reads, after one page visit.

A Studio read was a whole page: start the browser, load Studio, switch to the
channel, then call `youtubei/v1/...` from inside it (`studio.INNERTUBE_JS`).
That call needs only what the page knows - the API key, the client context,
the channel and session indexes - plus the account's cookies and a
SAPISIDHASH, which is a SHA-1 anyone can compute. So the first visit to a
channel remembers those values (kept on disk for `TTL`), and every later read
is one HTTPS request from here: no window, no page, no JavaScript.

Anything that is not a clean 200 returns None, and the caller does it the old
way through the page - which also refreshes what is remembered.
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import platform
import time
from pathlib import Path
from typing import Any

import httpx

from core.firefox.profiles import logger

ORIGIN = "https://studio.youtube.com"
TTL = 12 * 3600.0
TIMEOUT = 30.0

# The values `studio.INNERTUBE_JS` reads from the page, read once and kept.
CONFIG_JS = r"""
() => {
  const get = (k) => (window.ytcfg && window.ytcfg.get ? window.ytcfg.get(k) : null);
  return {
    key: get('INNERTUBE_API_KEY'),
    context: get('INNERTUBE_CONTEXT'),
    channel: get('CHANNEL_ID'),
    session_index: get('SESSION_INDEX'),
    page_id: get('DELEGATED_SESSION_ID'),
    user_agent: navigator.userAgent,
  };
}
"""


def _agent() -> str:
    return f"Mozilla/5.0 (X11; Linux {platform.machine()}; rv:153.0) Gecko/20100101 Firefox/153.0"


class StudioDirect:
    def __init__(self, path: Path, clock: Any = time.time) -> None:
        self.path = path
        self.clock = clock
        self._configs: dict[str, dict[str, Any]] = {}
        try:
            saved = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                self._configs = {k: v for k, v in saved.items() if isinstance(v, dict)}
        except (OSError, ValueError):
            pass

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temp = self.path.with_suffix(".tmp")
            temp.write_text(json.dumps(self._configs), encoding="utf-8")
            os.replace(temp, self.path)
        except OSError as exc:
            logger.warning(f"Could not save the Studio config cache {self.path}: {exc}")

    def remember(self, config: dict[str, Any] | None) -> None:
        """Keep what an open Studio page says about its channel."""
        if not config or not config.get("key") or not config.get("context") or not config.get("channel"):
            return
        self._configs[str(config["channel"])] = {**config, "at": self.clock()}
        self._save()

    def known(self, channel_id: str) -> dict[str, Any] | None:
        config = self._configs.get(channel_id)
        if config is None or self.clock() - float(config.get("at") or 0) > TTL:
            return None
        return config

    def forget(self, channel_id: str) -> None:
        if self._configs.pop(channel_id, None) is not None:
            self._save()

    @staticmethod
    def headers(config: dict[str, Any], cookies: list[dict[str, Any]], now: float) -> dict[str, str] | None:
        jar = {c["name"]: c["value"] for c in cookies if "youtube.com" in str(c.get("domain", ""))}
        sapisid = jar.get("SAPISID") or jar.get("__Secure-3PAPISID")
        if not sapisid:
            return None
        ts = int(now)
        digest = hashlib.sha1(f"{ts} {sapisid} {ORIGIN}".encode()).hexdigest()  # noqa: S324 - Google's scheme
        headers = {
            "content-type": "application/json",
            "authorization": f"SAPISIDHASH {ts}_{digest}",
            "x-origin": ORIGIN,
            "origin": ORIGIN,
            "x-goog-authuser": str(config.get("session_index") or 0),
            "user-agent": str(config.get("user_agent") or _agent()),
            "cookie": "; ".join(f"{name}={value}" for name, value in jar.items()),
        }
        if config.get("page_id"):
            headers["x-goog-pageid"] = str(config["page_id"])
        return headers

    @staticmethod
    def payload(config: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
        context = copy.deepcopy(config.get("context") or {})
        context["user"] = {
            **(context.get("user") or {}),
            "delegationContext": {
                "externalChannelId": config["channel"],
                "roleType": {"channelRoleType": "CREATOR_CHANNEL_ROLE_TYPE_OWNER"},
            },
        }
        return {"context": context, **body}

    async def call(self, channel_id: str, endpoint: str, body: dict[str, Any], cookies: list[dict[str, Any]]) -> dict[str, Any] | None:
        """Studio's answer, or None to have the caller go through the page."""
        config = self.known(channel_id)
        if config is None:
            return None
        headers = self.headers(config, cookies, self.clock())
        if headers is None:
            return None
        url = f"{ORIGIN}/youtubei/v1/{endpoint}?alt=json&key={config['key']}"
        try:
            async with httpx.AsyncClient(timeout=TIMEOUT) as http:
                response = await http.post(url, headers=headers, json=self.payload(config, body))
        except httpx.HTTPError as exc:
            logger.info(f"Studio direct {endpoint} failed ({exc}); using the page")
            return None
        if response.status_code != 200:
            logger.info(f"Studio direct {endpoint} answered {response.status_code}; using the page")
            if response.status_code in (401, 403):
                self.forget(channel_id)
            return None
        try:
            return response.json()
        except ValueError:
            return None
