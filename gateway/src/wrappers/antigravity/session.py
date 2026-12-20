"""Per-conversation request metadata: the labels and ids the CLI stamps on calls.

Ported from `agy-request-metadata.js`. A session is keyed by the OpenAI `user`
field (the conversation id) so one chat keeps one trajectory across turns.
"""

import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from . import constants

FNV1A_64_OFFSET = 0xCBF29CE484222325
FNV1A_64_PRIME = 0x100000001B3
DEFAULT_TTL = 24 * 60 * 60
DEFAULT_MAX = 256


def fnv1a64_signed(text: str) -> str:
    value = FNV1A_64_OFFSET
    for byte in text.encode():
        value ^= byte
        value = (value * FNV1A_64_PRIME) & 0xFFFFFFFFFFFFFFFF
    if value >= 1 << 63:
        value -= 1 << 64
    return str(value)


@dataclass
class SessionContext:
    conversation_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    trajectory_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    numeric_session_id: str = field(default_factory=lambda: fnv1a64_signed(constants.WORKSPACE_URI))
    last_execution_id: str | None = None
    used_claude: bool = False
    used_non_gemini: bool = False


@dataclass
class _Entry:
    context: SessionContext
    last_accessed: float
    last_request: float = 0


class SessionStore:
    def __init__(
        self, *, ttl: float = DEFAULT_TTL, max_entries: int = DEFAULT_MAX, now: Callable[[], float] = time.time
    ) -> None:
        self._entries: dict[str, _Entry] = {}
        self._ttl = ttl
        self._max = max_entries
        self._now = now

    def begin(self, key: str) -> tuple[SessionContext, int]:
        """(session, timestamp in ms) - timestamps strictly increase per session."""
        now = self._now()
        self._prune(now, key)
        entry = self._entries.get(key)
        if entry is None:
            entry = _Entry(SessionContext(), now)
            self._entries[key] = entry
        entry.last_accessed = now
        timestamp = max(int(now * 1000), int(entry.last_request) + 1)
        entry.last_request = timestamp
        return entry.context, timestamp

    def _prune(self, now: float, keep: str) -> None:
        expiry = now - self._ttl
        for key in [k for k, v in self._entries.items() if k != keep and v.last_accessed < expiry]:
            del self._entries[key]
        while len(self._entries) >= self._max and keep not in self._entries:
            oldest = min(
                (k for k in self._entries if k != keep), key=lambda k: self._entries[k].last_accessed, default=None
            )
            if oldest is None:
                break
            del self._entries[oldest]

    def __len__(self) -> int:
        return len(self._entries)


def count_steps(request: dict[str, Any]) -> int:
    contents = request.get("contents")
    if not isinstance(contents, list):
        return 1
    parts = sum(len(c.get("parts", [])) for c in contents if isinstance(c, dict) and isinstance(c.get("parts"), list))
    return max(1, parts)


def request_metadata(session: SessionContext, request: dict[str, Any], model: str, timestamp: int) -> dict[str, Any]:
    last_step = count_steps(request) + (1 if session.last_execution_id else 0)
    lower = model.lower()
    is_claude = lower.startswith("claude-")
    session.used_claude = session.used_claude or is_claude
    session.used_non_gemini = session.used_non_gemini or is_claude or lower.startswith("gpt-")
    labels: dict[str, str] = {}
    if session.last_execution_id:
        labels["last_execution_id"] = session.last_execution_id
    labels["last_step_index"] = str(last_step)
    model_enum = constants.MODEL_ENUM_BY_WIRE_MODEL.get(lower)
    if model_enum:
        labels["model_enum"] = model_enum
    labels["trajectory_id"] = session.trajectory_id
    labels["used_claude"] = "true" if session.used_claude else "false"
    labels["used_claude_conservative"] = "true" if session.used_claude else "false"
    labels["used_non_gemini_model"] = "true" if session.used_non_gemini else "false"
    return {
        "requestId": f"agent/{session.conversation_id}/{timestamp}/{session.trajectory_id}/{last_step + 1}",
        "sessionId": session.numeric_session_id,
        "labels": labels,
    }


def order_request(request: dict[str, Any]) -> dict[str, Any]:
    ordered = {key: request[key] for key in constants.REQUEST_FIELD_ORDER if key in request}
    ordered.update({key: value for key, value in request.items() if key not in ordered})
    return ordered


__all__ = ["SessionContext", "SessionStore", "count_steps", "fnv1a64_signed", "order_request", "request_metadata"]
