"""Server-side chat history, in one SQLite file.

The wrappers are stateless - every request opens one chat in the web app and
closes it - so a conversation's memory lives here and travels in the prompt,
which is exactly how the OpenAI API behaves with a client-side history. This
store only saves the caller from carrying it.

Concurrency rules, both enforced here:

* **One writer, many threads.** sqlite3 is used from `asyncio.to_thread`, through
  one connection guarded by a lock, in WAL mode so a reader never waits on a
  writer. No new dependency.
* **One request at a time per conversation.** Two requests on the same
  conversation would each read the same history and each append their own turn,
  interleaving two answers to questions neither saw. `lock(id)` serialises them,
  so the second sees the first's reply. Different conversations never wait on
  each other.
"""

import asyncio
import sqlite3
import threading
import time
import uuid
import weakref
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    provider TEXT,
    title TEXT,
    model TEXT,
    system TEXT,
    created REAL NOT NULL,
    updated REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    provider TEXT,
    account TEXT,
    created REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages(conversation_id, id);
"""

TITLE_CHARS = 60


class HistoryStore:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._db: sqlite3.Connection | None = None
        self._guard = threading.Lock()
        self._locks: weakref.WeakValueDictionary[str, asyncio.Lock] = (
            weakref.WeakValueDictionary()
        )

    # -- lifecycle ---------------------------------------------------------

    def open(self) -> None:
        if self._db is not None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, check_same_thread=False, timeout=30)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA synchronous=NORMAL")
        db.executescript(SCHEMA)
        columns = {row[1] for row in db.execute("PRAGMA table_info(conversations)")}
        if "provider" not in columns:
            # A database from before conversations belonged to one provider.
            db.execute("ALTER TABLE conversations ADD COLUMN provider TEXT")
        db.commit()
        self._db = db

    def close(self) -> None:
        with self._guard:
            if self._db is not None:
                self._db.close()
                self._db = None

    def lock(self, conversation_id: str) -> asyncio.Lock:
        """The per-conversation lock. Kept alive only while someone holds it."""
        lock = self._locks.get(conversation_id)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[conversation_id] = lock
        return lock

    async def _run(self, fn: Any, *args: Any) -> Any:
        def call() -> Any:
            with self._guard:
                if self._db is None:
                    self.open()
                assert self._db is not None
                try:
                    result = fn(self._db, *args)
                    self._db.commit()
                    return result
                except BaseException:
                    self._db.rollback()
                    raise

        return await asyncio.to_thread(call)

    # -- conversations -----------------------------------------------------

    async def create(
        self,
        *,
        provider: str | None = None,
        title: str | None = None,
        model: str | None = None,
        system: str | None = None,
    ) -> dict[str, Any]:
        conversation_id = f"conv_{uuid.uuid4().hex}"
        now = time.time()

        def insert(db: sqlite3.Connection) -> None:
            db.execute(
                "INSERT INTO conversations (id, provider, title, model, system, created, updated) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (conversation_id, provider, title, model, system, now, now),
            )

        await self._run(insert)
        return await self.get(conversation_id)  # type: ignore[return-value]

    async def get(self, conversation_id: str) -> dict[str, Any] | None:
        def select(db: sqlite3.Connection) -> dict[str, Any] | None:
            row = db.execute(
                "SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) "
                "AS message_count FROM conversations c WHERE c.id = ?",
                (conversation_id,),
            ).fetchone()
            return dict(row) if row else None

        return await self._run(select)

    async def list(
        self, *, provider: str | None = None, limit: int = 20, after: str | None = None
    ) -> tuple[list[dict[str, Any]], bool]:
        """Newest first. `after` is the last id of the previous page."""

        def select(db: sqlite3.Connection) -> tuple[list[dict[str, Any]], bool]:
            params: list[Any] = []
            clauses: list[str] = []
            if provider is not None:
                clauses.append("c.provider = ?")
                params.append(provider)
            if after:
                anchor = db.execute(
                    "SELECT rowid FROM conversations WHERE id = ?", (after,)
                ).fetchone()
                if anchor is None:
                    return [], False
                clauses.append("c.rowid < ?")
                params.append(anchor[0])
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            rows = db.execute(
                "SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) "
                f"AS message_count FROM conversations c {where} "
                "ORDER BY c.rowid DESC LIMIT ?",
                (*params, limit + 1),
            ).fetchall()
            items = [dict(row) for row in rows[:limit]]
            return items, len(rows) > limit

        return await self._run(select)

    async def update(self, conversation_id: str, **fields: Any) -> dict[str, Any] | None:
        allowed = {key: value for key, value in fields.items() if key in ("title", "model", "system")}

        def change(db: sqlite3.Connection) -> int:
            if not allowed:
                return db.execute(
                    "SELECT COUNT(*) FROM conversations WHERE id = ?", (conversation_id,)
                ).fetchone()[0]
            assignments = ", ".join(f"{key} = ?" for key in allowed)
            return db.execute(
                f"UPDATE conversations SET {assignments}, updated = ? WHERE id = ?",
                (*allowed.values(), time.time(), conversation_id),
            ).rowcount

        if not await self._run(change):
            return None
        return await self.get(conversation_id)

    async def delete(self, conversation_id: str) -> bool:
        def remove(db: sqlite3.Connection) -> bool:
            return db.execute(
                "DELETE FROM conversations WHERE id = ?", (conversation_id,)
            ).rowcount > 0

        return await self._run(remove)

    # -- messages ----------------------------------------------------------

    async def messages(self, conversation_id: str) -> list[dict[str, Any]]:
        def select(db: sqlite3.Connection) -> list[dict[str, Any]]:
            rows = db.execute(
                "SELECT role, content, provider, account, created FROM messages "
                "WHERE conversation_id = ? ORDER BY id",
                (conversation_id,),
            ).fetchall()
            return [dict(row) for row in rows]

        return await self._run(select)

    async def append(
        self, conversation_id: str, turns: list[dict[str, Any]]
    ) -> bool:
        """Add a request's turns and its reply in one transaction.

        All or nothing: a failed request stores neither its question nor a
        half-answer, so the caller can simply send it again. Returns False when
        the conversation was deleted while the reply was being written.
        """
        now = time.time()

        def insert(db: sqlite3.Connection) -> bool:
            exists = db.execute(
                "SELECT title FROM conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
            if exists is None:
                return False
            db.executemany(
                "INSERT INTO messages (conversation_id, role, content, provider, account, created) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                [
                    (
                        conversation_id,
                        turn["role"],
                        turn["content"],
                        turn.get("provider"),
                        turn.get("account"),
                        now,
                    )
                    for turn in turns
                ],
            )
            title = exists[0]
            if not title:
                first = next(
                    (t["content"] for t in turns if t["role"] == "user" and t["content"].strip()),
                    None,
                )
                if first:
                    title = " ".join(first.split())[:TITLE_CHARS]
            db.execute(
                "UPDATE conversations SET updated = ?, title = ? WHERE id = ?",
                (now, title, conversation_id),
            )
            return True

        return await self._run(insert)


__all__ = ["HistoryStore"]
