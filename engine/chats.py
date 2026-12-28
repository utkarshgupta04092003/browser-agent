import json
import re
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timezone

from .config import SETTINGS_PATH

DB_PATH = SETTINGS_PATH.with_name("chats.sqlite3")
SECRET_PATTERN = re.compile(
    r"(?i)\b(?:sk-(?:ant-)?[a-z0-9_-]{16,}|AIza[a-z0-9_-]{30,}|gh[pousr]_[a-z0-9]{20,}|"
    r"bearer\s+[a-z0-9._~-]{12,}|(?:password|api[_ -]?key|access[_ -]?token|otp)\s*[:=]\s*[^\s,;]+)"
)


def redact(text, key=None):
    if not isinstance(text, str):
        return text
    if key and len(key) >= 8:
        text = text.replace(key, "[redacted]")
    return SECRET_PATTERN.sub("[redacted]", text)


@contextmanager
def _db():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(DB_PATH)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("""
            CREATE TABLE IF NOT EXISTS chat_turns (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                prompt TEXT NOT NULL,
                reply TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                updated_at TEXT NOT NULL
            )
        """)
        db.execute("CREATE INDEX IF NOT EXISTS chat_turns_session ON chat_turns(session_id)")
        yield db


def _now():
    return datetime.now(timezone.utc).isoformat()


def sessions():
    with _db() as db:
        return [dict(row) for row in db.execute("""
            SELECT session_id AS id,
                   substr((SELECT prompt FROM chat_turns WHERE id = t.session_id), 1, 72) AS title,
                   max(updated_at) AS updated_at
            FROM chat_turns t GROUP BY session_id ORDER BY updated_at DESC
        """)]


def turns(session_id):
    with _db() as db:
        return [dict(row) for row in db.execute("""
            SELECT prompt, reply, status FROM chat_turns WHERE session_id = ? ORDER BY rowid
        """, (session_id,))]


def _history(db, session_id):
    if session_id is not None and not db.execute(
        "SELECT 1 FROM chat_turns WHERE id = ? AND session_id = id", (session_id,)
    ).fetchone():
        raise LookupError("Chat session not found")
    rows = db.execute("""
        SELECT substr(prompt, 1, 2000), substr(reply, 1, 2000)
        FROM chat_turns WHERE session_id = ? AND status = 'done'
        ORDER BY rowid DESC LIMIT 8
    """, (session_id,)).fetchall()
    return [{"user": row[0], "assistant": row[1]} for row in reversed(rows)]


def context(session_id):
    if session_id is None:
        return []
    with _db() as db:
        return _history(db, session_id)


def begin(task_id, session_id, prompt):
    with _db() as db:
        history = _history(db, session_id)
        session_id = session_id or task_id
        db.execute("""
            INSERT INTO chat_turns (id, session_id, prompt, updated_at) VALUES (?, ?, ?, ?)
        """, (task_id, session_id, prompt, _now()))
    return session_id, history


def finish(task_id, event):
    status = event["type"]
    reply = event.get("text") if status == "done" else None
    with _db() as db:
        db.execute("UPDATE chat_turns SET reply = ?, status = ?, updated_at = ? WHERE id = ?",
                   (reply, status, _now(), task_id))


def prompt_with_history(prompt, history, attachment=None):
    if not history and not attachment:
        return prompt
    context = {"previous_turns": history, "current_request": prompt}
    if attachment:
        context["attachment_text"] = attachment
    return json.dumps(context, ensure_ascii=False)
