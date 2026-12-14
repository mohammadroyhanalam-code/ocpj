"""SQLite-backed long-term memory for Nova calls.

The store is deliberately small and dependency-free: one SQLite file, WAL mode,
and short-lived connections so it also works from FastAPI's thread pool.
"""

from __future__ import annotations

import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id              TEXT PRIMARY KEY,
    persona         TEXT,
    voice           TEXT,
    summary         TEXT NOT NULL DEFAULT '',
    summary_upto_id INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content    TEXT NOT NULL,
    emotion    TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_session_id
    ON messages(session_id, id);
"""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _row_to_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    return dict(row) if row is not None else None


class MemoryStore:
    """Persistent call memory.

    Every public method opens its own connection. A process-local lock keeps
    writes deterministic when the WebSocket handler and HTTP routes overlap.
    """

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self._lock = threading.RLock()

    # ------------------------------------------------------------------ setup
    def init(self) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock:
            with self._connect() as conn:
                conn.execute("PRAGMA journal_mode=WAL")
                conn.executescript(SCHEMA)

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=15000")
        return conn

    # ---------------------------------------------------------------- sessions
    def ensure_session(
        self,
        session_id: str,
        *,
        persona: str | None = None,
        voice: str | None = None,
    ) -> dict[str, Any]:
        now = _now()
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO sessions (id, persona, voice, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        persona = COALESCE(sessions.persona, excluded.persona),
                        voice = COALESCE(sessions.voice, excluded.voice),
                        updated_at = excluded.updated_at
                    """,
                    (session_id, persona, voice, now, now),
                )
                row = conn.execute(
                    "SELECT * FROM sessions WHERE id = ?", (session_id,)
                ).fetchone()
        return dict(row)

    def get_session(self, session_id: str) -> dict[str, Any] | None:
        with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT * FROM sessions WHERE id = ?", (session_id,)
                ).fetchone()
        return _row_to_dict(row)

    def update_settings(
        self,
        session_id: str,
        *,
        persona: str | None = None,
        voice: str | None = None,
    ) -> None:
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    UPDATE sessions
                    SET persona = COALESCE(?, persona),
                        voice = COALESCE(?, voice),
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (persona, voice, _now(), session_id),
                )

    def list_sessions(self) -> list[dict[str, Any]]:
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    """
                    SELECT s.*,
                           (SELECT COUNT(*) FROM messages m
                            WHERE m.session_id = s.id) AS message_count
                    FROM sessions s
                    ORDER BY s.updated_at DESC
                    """
                ).fetchall()
        return [dict(row) for row in rows]

    def delete_session(self, session_id: str) -> bool:
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
        return cur.rowcount > 0

    def clear_memory(self, session_id: str) -> None:
        """Forget the conversation but keep the session's persona/voice."""
        with self._lock:
            with self._connect() as conn:
                conn.execute("DELETE FROM messages WHERE session_id = ?", (session_id,))
                conn.execute(
                    """
                    UPDATE sessions
                    SET summary = '', summary_upto_id = 0, updated_at = ?
                    WHERE id = ?
                    """,
                    (_now(), session_id),
                )

    # ---------------------------------------------------------------- messages
    def add_message(
        self,
        session_id: str,
        role: str,
        content: str,
        *,
        emotion: str | None = None,
    ) -> int:
        if role not in {"user", "assistant", "system"}:
            raise ValueError(f"Unsupported role: {role}")
        now = _now()
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute(
                    """
                    INSERT INTO messages (session_id, role, content, emotion, created_at)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (session_id, role, content, emotion, now),
                )
                conn.execute(
                    "UPDATE sessions SET updated_at = ? WHERE id = ?",
                    (now, session_id),
                )
                return int(cur.lastrowid)

    def get_messages(
        self,
        session_id: str,
        *,
        limit: int | None = None,
        after_id: int = 0,
    ) -> list[dict[str, Any]]:
        sql = (
            "SELECT * FROM messages "
            "WHERE session_id = ? AND id > ? "
            "ORDER BY id ASC"
        )
        params: list[Any] = [session_id, after_id]
        if limit is not None:
            # Take the newest N, then restore chronological order.
            sql = (
                "SELECT * FROM ("
                "  SELECT * FROM messages "
                "  WHERE session_id = ? AND id > ? "
                "  ORDER BY id DESC LIMIT ?"
                ") ORDER BY id ASC"
            )
            params.append(int(limit))
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(sql, params).fetchall()
        return [dict(row) for row in rows]

    def get_context_messages(
        self, session_id: str, *, limit: int = 24
    ) -> list[dict[str, Any]]:
        session = self.get_session(session_id)
        after_id = int(session["summary_upto_id"]) if session else 0
        return self.get_messages(session_id, limit=limit, after_id=after_id)

    def count_messages(self, session_id: str) -> int:
        with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT COUNT(*) AS n FROM messages WHERE session_id = ?",
                    (session_id,),
                ).fetchone()
        return int(row["n"])

    # ----------------------------------------------------------------- summary
    def get_summary(self, session_id: str) -> str:
        session = self.get_session(session_id)
        return str(session["summary"]) if session else ""

    def get_unsummarized_messages(
        self, session_id: str, *, limit: int = 40
    ) -> list[dict[str, Any]]:
        session = self.get_session(session_id)
        after_id = int(session["summary_upto_id"]) if session else 0
        # Oldest first: a summary may only advance past messages it actually
        # covered, otherwise a burst of messages could be skipped forever.
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT * FROM messages "
                    "WHERE session_id = ? AND id > ? "
                    "ORDER BY id ASC LIMIT ?",
                    (session_id, after_id, int(limit)),
                ).fetchall()
        return [dict(row) for row in rows]

    def set_summary(self, session_id: str, summary: str, upto_id: int) -> None:
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    UPDATE sessions
                    SET summary = ?, summary_upto_id = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (summary, upto_id, _now(), session_id),
                )

    # ------------------------------------------------------------------ memory
    def get_memory(self, session_id: str) -> dict[str, Any] | None:
        session = self.get_session(session_id)
        if session is None:
            return None
        messages = self.get_messages(session_id)
        return {
            "session": session,
            "summary": session["summary"],
            "message_count": len(messages),
            # The full transcript lets the UI restore an existing chat without
            # silently dropping older turns.
            "history": messages,
            "recent_messages": messages[-30:],
        }


__all__ = ["MemoryStore"]
