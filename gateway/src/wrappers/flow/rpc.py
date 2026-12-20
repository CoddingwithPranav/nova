"""Read a generation's result from Flow's own RPC traffic.

The rebuilt app talks to one endpoint, `flow.google.com/_/AiSandboxAngularFrontend
/data/batchexecute?rpcids=<id>` - Google's internal BOQ protocol. Captured live on
2026-09-11:

* `ogiZ0b` submits an image and answers with the finished media, download URL
  included.
* `YhhmEf` submits a video and answers with its media id while it renders.
* `jwpduf` is the page polling render status every few seconds.
* `as29s` is the page fetching one media item, signed video URL included, once
  it has finished.

Every media item is a list shaped `[media_id, project_id|null, workflow_id, ...]`
and every download URL is `https://flow-content.google/{image|video}/<media_id>
?Expires=...`. Those two facts are what this module relies on - not positions
deeper in Google's arrays, which move between builds - so a reshuffle there does
not break it. When even these stop matching, the caller falls back to diffing the
grid and says so in the log.

Why bother, when the grid works: the grid was a guess ("a tile that was not
there before"), and it guessed wrong the day the grid started rendering lazily.
The submit response names *this* request's media id, so there is nothing to
guess.
"""

import asyncio
import contextlib
import json
import re
from collections.abc import Iterable
from typing import Any

# Which RPC submits which kind. The kind is also re-checked from the URL and
# from the downloaded bytes, so a wrong entry here cannot return a wrong result.
SUBMIT_RPCS = {"ogiZ0b": "image", "YhhmEf": "video"}
# The page's own status poll and media fetch. Image-to-video's submit reply does
# not carry the media, so its id is first seen in the status poll (captured
# 2026-09-11) - found there by the prompt echo, which is expected, not a change.
STATUS_RPCS = frozenset({"jwpduf", "as29s"})
BATCH_PATH = "/data/batchexecute"

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
MEDIA_URL = re.compile(
    r"https://flow-content\.google/(image|video)/"
    r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"
    r"(?:\?[^\"\s\\]*)?"
)


def rpc_ids(url: str) -> list[str]:
    """The rpc ids a batchexecute URL carries (`rpcids=a,b`)."""
    match = re.search(r"[?&]rpcids=([^&]+)", url)
    return match.group(1).split(",") if match else []


def frames(body: str) -> list[tuple[str, Any]]:
    """`(rpc_id, payload)` for every `wrb.fr` entry in a batchexecute body.

    The body is `)]}'` followed by length-prefixed JSON chunks. Rather than trust
    the lengths, each line that parses as JSON is taken - the chunks are one per
    line in every response captured. The payload is itself a JSON string.
    """
    found: list[tuple[str, Any]] = []
    for line in body.splitlines():
        line = line.strip()
        if not line.startswith("["):
            continue
        try:
            chunk = json.loads(line)
        except json.JSONDecodeError:
            continue
        for entry in chunk if isinstance(chunk, list) else []:
            if (
                isinstance(entry, list)
                and len(entry) >= 3
                and entry[0] == "wrb.fr"
                and isinstance(entry[2], str)
            ):
                try:
                    found.append((str(entry[1]), json.loads(entry[2])))
                except json.JSONDecodeError:
                    continue
    return found


def _walk(node: Any):
    if isinstance(node, list):
        yield node
        for child in node:
            yield from _walk(child)


def media_ids(payload: Any) -> list[str]:
    """Media ids in a payload, in order: every `[uuid, _, uuid, ...]` list.

    The first uuid is the media, the third its workflow. A workflow entry is
    `[workflow_id, null, null, ...]` and does not match, which is what keeps the
    workflow id out of the result.
    """
    ids: list[str] = []
    for node in _walk(payload):
        if (
            len(node) >= 3
            and isinstance(node[0], str)
            and isinstance(node[2], str)
            and UUID.match(node[0])
            and UUID.match(node[2])
            and node[0] not in ids
        ):
            ids.append(node[0])
    return ids


def media_urls(text: str) -> dict[str, dict[str, str]]:
    """`{media_id: {kind: url}}` for every download URL in a raw body.

    Works on the raw text, so it does not depend on where the URL sits. JSON
    escapes (`\\u003d`, `\\u0026`) are undone first - they appear once or twice
    depending on nesting - so the URL comes back usable as-is.
    """
    unescaped = text
    for _ in range(3):
        unescaped = (
            unescaped.replace("\\\\u003d", "=").replace("\\\\u0026", "&")
            .replace("\\u003d", "=").replace("\\u0026", "&")
        )
    found: dict[str, dict[str, str]] = {}
    for match in MEDIA_URL.finditer(unescaped):
        kind, media_id = match.group(1), match.group(2)
        found.setdefault(media_id, {}).setdefault(kind, match.group(0))
    return found


def _strings(node: Any):
    if isinstance(node, str):
        yield node
    elif isinstance(node, list):
        for child in node:
            yield from _strings(child)


def _echoes(payload: Any, prompt: str) -> bool:
    """Whether a payload carries the prompt Flow was sent (it echoes it back)."""
    needle = prompt.strip()[:80]
    return bool(needle) and any(needle in text for text in _strings(payload))


def submitted(
    url: str,
    body: str,
    *,
    prompt: str | None = None,
    known: Iterable[str] = (),
) -> tuple[str | None, list[str], str] | None:
    """`(kind, media_ids, rpc_id)` when this response carries a new generation.

    Two ways to recognise one:

    * a known submit RPC (`SUBMIT_RPCS`), whose kind is then known too;
    * any RPC whose payload echoes the exact prompt just typed and names media
      that was not on the page before (`known` - the grid baseline's keys). This
      is what finds a submit call nobody has captured yet - image-to-video goes
      through a different one from text-to-video - and it survives Google
      renaming them. The kind is then left to the URL and the bytes.
    """
    known = list(known)

    def new(ids: list[str]) -> list[str]:
        return [i for i in ids if not any(i in key for key in known)]

    for rpc in rpc_ids(url):
        kind = SUBMIT_RPCS.get(rpc)
        for frame_rpc, payload in frames(body):
            if frame_rpc != rpc:
                continue
            if kind is None and not (prompt and _echoes(payload, prompt)):
                continue
            ids = new(media_ids(payload))
            if ids:
                return kind, ids, rpc
    return None


class RpcWatch:
    """Listen to one page's batchexecute responses for the length of a request.

    Attached just before the prompt is submitted. The composer is serialised
    per account (one per project), so the first submit response seen after that
    is this request's own. Later responses - the page polling and fetching the
    finished media - fill in download URLs by media id.
    """

    def __init__(
        self, page: Any, *, prompt: str | None = None, known: Iterable[str] = ()
    ) -> None:
        self.page = page
        self.prompt = prompt
        self.known = list(known)
        self.kind: str | None = None
        self.rpc: str | None = None
        self.seen: list[str] = []
        self.ids: list[str] = []
        self.urls: dict[str, dict[str, str]] = {}
        self._submitted = asyncio.Event()
        self._tasks: set[asyncio.Task[None]] = set()
        page.on("response", self._on_response)

    def _on_response(self, response: Any) -> None:
        if BATCH_PATH not in getattr(response, "url", ""):
            return
        task = asyncio.ensure_future(self._read(response))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _read(self, response: Any) -> None:
        try:
            text = await response.text()
        except Exception:  # noqa: BLE001 - a body we cannot read is just skipped
            return
        self.feed(response.url, text)

    def feed(self, url: str, text: str) -> None:
        self.seen.extend(r for r in rpc_ids(url) if r not in self.seen)
        if not self.ids:
            found = submitted(url, text, prompt=self.prompt, known=self.known)
            if found is not None:
                self.kind, self.ids, self.rpc = found
                self._submitted.set()
        for media_id, kinds in media_urls(text).items():
            self.urls.setdefault(media_id, {}).update(kinds)

    async def wait_submitted(self, timeout: float) -> bool:
        try:
            await asyncio.wait_for(self._submitted.wait(), timeout)
        except TimeoutError:
            return False
        return True

    def url_for(self, kind: str) -> tuple[str, str] | None:
        """`(media_id, url)` of this request's first media with a `kind` URL."""
        for media_id in self.ids:
            url = self.urls.get(media_id, {}).get(kind)
            if url:
                return media_id, url
        return None

    def close(self) -> None:
        with contextlib.suppress(Exception):
            self.page.remove_listener("response", self._on_response)


__all__ = [
    "BATCH_PATH",
    "SUBMIT_RPCS",
    "RpcWatch",
    "frames",
    "media_ids",
    "media_urls",
    "rpc_ids",
    "submitted",
]
