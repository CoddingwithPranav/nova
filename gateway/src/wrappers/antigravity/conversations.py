"""Server-side chats: one JSON file each, so a client can be stateless.

Ported from `conversations/repository.ts`. Account and model are pinned once
the first message is in - a chat that switched models mid-way would carry one
family's thinking signatures into the other. Regenerate drops the last
assistant turn; edit-and-resend truncates at the edited user turn.
"""

import asyncio
import json
import os
import re
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .errors import InvalidRequestError, NotFoundError

TITLE_LIMIT = 72
ID_RE = re.compile(r"^[0-9a-f-]{36}$", re.IGNORECASE)

Content = str | list[dict[str, Any]]


def content_text(content: Content) -> str:
    if isinstance(content, str):
        return content
    return "\n".join(part.get("text", "") for part in content if part.get("type") == "text")


def _normalize(content: Content) -> Content:
    if isinstance(content, str):
        return content
    parts = []
    for part in content:
        if part.get("type") == "text" and part.get("text"):
            parts.append({"type": "text", "text": part["text"]})
        elif part.get("type") == "image_url" and (part.get("image_url") or {}).get("url"):
            parts.append({"type": "image_url", "image_url": {"url": part["image_url"]["url"]}})
    return parts


def _has_image(content: Content) -> bool:
    return isinstance(content, list) and any(part.get("type") == "image_url" for part in content)


def title_from(text: str) -> str:
    title = re.sub(r"\s+", " ", text.strip())
    if not title:
        return "New chat"
    return title if len(title) <= TITLE_LIMIT else title[: TITLE_LIMIT - 1].rstrip() + "…"


def summary(conversation: dict[str, Any]) -> dict[str, Any]:
    body = {key: value for key, value in conversation.items() if key != "messages"}
    body["message_count"] = len(conversation["messages"])
    return body


class ConversationStore:
    def __init__(self, data_dir: Path, *, now: Callable[[], float] = time.time) -> None:
        self.dir = data_dir / "conversations"
        self._now = now
        self._locks: dict[str, asyncio.Lock] = {}

    def initialize(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.dir, 0o700)
        except OSError:
            pass

    def _path(self, conversation_id: str) -> Path:
        if not ID_RE.match(conversation_id):
            raise NotFoundError("Invalid conversation id")
        return self.dir / f"{conversation_id}.json"

    def _lock(self, conversation_id: str) -> asyncio.Lock:
        return self._locks.setdefault(conversation_id, asyncio.Lock())

    def _write(self, conversation: dict[str, Any]) -> None:
        destination = self._path(conversation["id"])
        temporary = destination.with_name(f"{destination.name}.{uuid.uuid4().hex}.tmp")
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as handle:
            handle.write(json.dumps(conversation) + "\n")
        os.replace(temporary, destination)
        os.chmod(destination, 0o600)

    def create(self, account_id: str, model: str, *, title: str | None = None) -> dict[str, Any]:
        if not account_id.strip():
            raise InvalidRequestError("Account is required")
        if not model.strip():
            raise InvalidRequestError("Model is required")
        now = self._now()
        conversation = {
            "id": str(uuid.uuid4()),
            "title": title_from(title) if title else "New chat",
            "account_id": account_id,
            "model": model,
            "created_at": now,
            "updated_at": now,
            "messages": [],
        }
        self._write(conversation)
        return conversation

    def list(self) -> list[dict[str, Any]]:
        conversations = []
        for path in self.dir.glob("*.json"):
            try:
                conversations.append(summary(json.loads(path.read_text())))
            except (ValueError, OSError):
                continue
        return sorted(conversations, key=lambda item: item["updated_at"], reverse=True)

    def get(self, conversation_id: str) -> dict[str, Any]:
        path = self._path(conversation_id)
        try:
            return json.loads(path.read_text())
        except FileNotFoundError as exc:
            raise NotFoundError("Conversation not found") from exc

    async def _mutate(self, conversation_id: str, change: Callable[[dict[str, Any]], None]) -> dict[str, Any]:
        async with self._lock(conversation_id):
            conversation = self.get(conversation_id)
            change(conversation)
            conversation["updated_at"] = self._now()
            self._write(conversation)
            return conversation

    async def update(
        self, conversation_id: str, *, title: str | None = None, account_id: str | None = None, model: str | None = None
    ) -> dict[str, Any]:
        def change(conversation: dict[str, Any]) -> None:
            if conversation["messages"] and (account_id is not None or model is not None):
                raise InvalidRequestError("Account and model cannot change after a conversation starts")
            if title is not None:
                if not title.strip():
                    raise InvalidRequestError("Title cannot be empty")
                conversation["title"] = title_from(title)
            if account_id is not None:
                if not account_id.strip():
                    raise InvalidRequestError("Account is required")
                conversation["account_id"] = account_id
            if model is not None:
                if not model.strip():
                    raise InvalidRequestError("Model is required")
                conversation["model"] = model

        return await self._mutate(conversation_id, change)

    async def append_user(self, conversation_id: str, content: Content) -> dict[str, Any]:
        normalized = _normalize(content)
        text = content_text(normalized).strip()
        if not text and not _has_image(normalized):
            raise InvalidRequestError("Message cannot be empty")
        message: dict[str, Any] = {}

        def change(conversation: dict[str, Any]) -> None:
            message.update(
                id=str(uuid.uuid4()), role="user", content=text if isinstance(normalized, str) else normalized,
                created_at=self._now(), status="complete",
            )
            if not conversation["messages"] and conversation["title"] == "New chat":
                conversation["title"] = title_from(text or "Image")
            conversation["messages"].append(message)

        await self._mutate(conversation_id, change)
        return message

    async def append_assistant(
        self, conversation_id: str, content: str, status: str = "complete", tool_calls: list[dict[str, Any]] | None = None
    ) -> dict[str, Any]:
        message: dict[str, Any] = {}

        def change(conversation: dict[str, Any]) -> None:
            message.update(
                id=str(uuid.uuid4()), role="assistant", content=content, created_at=self._now(), status=status
            )
            if tool_calls:
                message["tool_calls"] = tool_calls
            conversation["messages"].append(message)

        await self._mutate(conversation_id, change)
        return message

    async def append_tool(self, conversation_id: str, tool_call_id: str, name: str, content: str) -> dict[str, Any]:
        if not tool_call_id.strip() or not name.strip() or not content.strip():
            raise InvalidRequestError("Tool result fields cannot be empty")
        message: dict[str, Any] = {}

        def change(conversation: dict[str, Any]) -> None:
            exists = any(
                call.get("id") == tool_call_id and (call.get("function") or {}).get("name") == name
                for item in conversation["messages"]
                for call in item.get("tool_calls") or []
            )
            if not exists:
                raise NotFoundError("Tool call not found")
            if any(item.get("tool_call_id") == tool_call_id for item in conversation["messages"]):
                raise InvalidRequestError("Tool result already submitted")
            message.update(
                id=str(uuid.uuid4()), role="tool", content=content, created_at=self._now(), status="complete",
                tool_call_id=tool_call_id, name=name,
            )
            conversation["messages"].append(message)

        await self._mutate(conversation_id, change)
        return message

    async def prepare_regeneration(self, conversation_id: str) -> dict[str, Any]:
        def change(conversation: dict[str, Any]) -> None:
            messages = conversation["messages"]
            if not messages or messages[-1]["role"] != "assistant":
                raise InvalidRequestError("Conversation has no assistant response to regenerate")
            messages.pop()

        return await self._mutate(conversation_id, change)

    async def edit_user(self, conversation_id: str, message_id: str, content: Content) -> dict[str, Any]:
        normalized = _normalize(content)
        text = content_text(normalized).strip()
        if not text and not _has_image(normalized):
            raise InvalidRequestError("Message cannot be empty")

        def change(conversation: dict[str, Any]) -> None:
            messages = conversation["messages"]
            index = next((i for i, item in enumerate(messages) if item["id"] == message_id), -1)
            if index < 0 or messages[index]["role"] != "user":
                raise NotFoundError("User message not found")
            edited = {
                **messages[index], "content": text if isinstance(normalized, str) else normalized,
                "created_at": self._now(), "status": "complete",
            }
            if index == 0:
                conversation["title"] = title_from(text or "Image")
            conversation["messages"] = [*messages[:index], edited]

        return await self._mutate(conversation_id, change)

    def remove(self, conversation_id: str) -> bool:
        path = self._path(conversation_id)
        try:
            path.unlink()
        except FileNotFoundError:
            return False
        return True


__all__ = ["Content", "ConversationStore", "content_text", "summary", "title_from"]
