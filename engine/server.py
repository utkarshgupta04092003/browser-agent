import logging
from logging.handlers import RotatingFileHandler
import asyncio
import json
import os
import re
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path

if sys.stdout is None or sys.stderr is None:
    sys.stdout = sys.stderr = open(os.devnull, "w")

import uvicorn
from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import chats, runner
from .browsers import detect
from .config import PROVIDERS, SETTINGS_PATH, VERSION, delete_key, load_settings, public_settings, save_settings, set_key
from .config import SETTINGS_PATH
from .providers import list_models, logger as provider_test_logger, test_provider

UI_DIR = Path(sys._MEIPASS) / "ui" if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent / "ui"
EXTENSION_ORIGIN = r"chrome-extension://dllmopmkballhdpnoblgigffjgbhehma"

_port = 8765

try:
    SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
    handler = RotatingFileHandler(SETTINGS_PATH.with_name("provider-tests.log"), maxBytes=512_000,
                                  backupCount=2, encoding="utf-8")
except OSError:
    handler = logging.StreamHandler()
handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
provider_test_logger.addHandler(handler)
provider_test_logger.setLevel(logging.INFO)
provider_test_logger.propagate = False

app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=rf"http://(127\.0\.0\.1|localhost):\d+|{EXTENSION_ORIGIN}",
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def guard_origin(request: Request, call_next):
    origin = request.headers.get("origin")
    allowed = {f"http://127.0.0.1:{_port}", f"http://localhost:{_port}"}
    if origin and origin not in allowed and not re.fullmatch(EXTENSION_ORIGIN, origin):
        return JSONResponse({"detail": "Forbidden origin"}, status_code=403)
    return await call_next(request)


def _require_provider(provider):
    if provider not in PROVIDERS:
        raise HTTPException(404, "Unknown provider")


@app.get("/api/health")
def health():
    return {"ok": True, "version": VERSION}


@app.get("/api/settings")
def get_settings():
    return public_settings()


@app.put("/api/settings")
def put_settings(partial: dict = Body(...)):
    if "theme" in partial and partial["theme"] not in ("dark", "light"):
        raise HTTPException(400, "Select a valid theme.")
    if "model" in partial and (not isinstance(partial["model"], str) or not partial["model"].strip()):
        raise HTTPException(400, "Select a model before saving.")
    provider = partial.get("provider")
    if provider in PROVIDERS and provider != load_settings()["provider"]:
        spec = PROVIDERS[provider]
        if not partial.get("model"):
            partial["model"] = spec["default_model"]
        if spec["needs_base_url"] and not partial.get("base_url"):
            partial["base_url"] = spec["default_base_url"]
    if "model" in partial and not partial["model"]:
        raise HTTPException(400, "Select a model before saving.")
    save_settings(partial)
    return public_settings()


@app.put("/api/keys/{provider}")
def put_key(provider: str, body: dict = Body(...)):
    _require_provider(provider)
    key = body.get("key")
    if not isinstance(key, str) or not key.strip():
        raise HTTPException(400, "Key is empty")
    try:
        set_key(provider, key.strip())
    except Exception:
        raise HTTPException(500, "Could not store key") from None
    return {"ok": True}


@app.delete("/api/keys/{provider}")
def remove_key(provider: str):
    _require_provider(provider)
    delete_key(provider)
    return {"ok": True}


@app.get("/api/providers")
def providers():
    return [{"id": provider, **spec} for provider, spec in PROVIDERS.items()]


@app.get("/api/models")
async def models(provider: str = "", base_url: str = ""):
    if provider not in PROVIDERS:
        return {"models": [], "error": "Unknown provider"}
    return await list_models(provider, base_url)


@app.post("/api/providers/test")
async def check_provider(body: dict = Body(...)):
    key = body.get("key")
    key = key.strip() if isinstance(key, str) and key.strip() else None
    return await test_provider(body.get("provider"), body.get("model"), body.get("base_url"), key)


@app.get("/api/browsers")
async def browsers(refresh: bool = False):
    return await asyncio.to_thread(detect, refresh)


@app.get("/api/chats")
@app.post("/api/chats")
def chat_sessions(request: Request):
    if request.headers.get("origin") != EXTENSION_ORIGIN:
        raise HTTPException(403, "Browser Agent extension required")
    return chats.sessions()


@app.get("/api/chats/{session_id}")
@app.post("/api/chats/{session_id}")
def chat_turns(session_id: str, request: Request):
    if request.headers.get("origin") != EXTENSION_ORIGIN:
        raise HTTPException(403, "Browser Agent extension required")
    turns = chats.turns(session_id)
    if not turns:
        raise HTTPException(404, "Chat session not found")
    return turns


@app.post("/api/tasks")
async def start_task(request: Request, body: dict = Body(...)):
    try:
        extension = request.headers.get("origin") == EXTENSION_ORIGIN
        session_id = body.get("session_id") if extension else None
        if session_id is not None and not isinstance(session_id, str):
            raise ValueError("Invalid chat session ID")
        attachment = body.get("attachment") if extension else None
        if attachment is not None and (not isinstance(attachment, str) or len(attachment) > 12_000):
            raise ValueError("Attachments must be text with at most 12,000 characters.")
        scope = body.get("browser_scope") if extension else None
        private = extension and body.get("private") is True
        if scope not in (None, "read"):
            raise ValueError("Invalid browser scope.")
        task_id = await runner.start(
            str(body.get("task") or ""), extension=extension, current_tab=extension and body.get("current_tab") is True,
            session_id=session_id, reference_tab=extension and body.get("reference_tab") is True,
            attachment=attachment, browser_scope=scope, private=private,
        )
        return {"task_id": task_id, **({"session_id": session_id or (None if private else task_id)} if extension else {})}
    except LookupError as e:
        raise HTTPException(404, str(e)) from None
    except runner.Busy:
        raise HTTPException(409, "A task is already running") from None
    except ValueError as e:
        raise HTTPException(400, str(e)) from None


@app.post("/api/tasks/{task_id}/browser")
async def browser_response(task_id: str, request: Request, body: dict = Body(...)):
    if request.headers.get("origin") != EXTENSION_ORIGIN:
        raise HTTPException(403, "Chrome extension required")
    try:
        if body.get("closed"):
            runner.extension_disconnected(task_id)
        elif not runner.extension_reply(task_id, body.get("request_id"), body.get("result") or {}):
            raise HTTPException(409, "No matching browser action")
    except KeyError:
        raise HTTPException(404, "Unknown task") from None
    return {"ok": True}


@app.get("/api/tasks/{task_id}/events")
async def task_events(task_id: str, request: Request):
    try:
        stream = runner.events(task_id)
    except KeyError:
        raise HTTPException(404, "Unknown task") from None
    last_id = request.headers.get("last-event-id", "")
    resume_after = int(last_id) if re.fullmatch(r"[0-9]{1,12}", last_id) else 0

    async def frames():
        index = 0
        async for event in stream:
            index += 1
            if index > resume_after:
                yield f"id: {index}\ndata: {json.dumps(event)}\n\n"

    return StreamingResponse(
        frames(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache"},
    )


@app.post("/api/tasks/{task_id}/stop")
async def stop_task(task_id: str, request: Request):
    try:
        if runner.is_extension_task(task_id) and request.headers.get("origin") != EXTENSION_ORIGIN:
            raise HTTPException(403, "Stop this task from the Browser Agent extension.")
        runner.stop(task_id)
    except KeyError:
        raise HTTPException(404, "Unknown task") from None
    return {"ok": True}


@app.post("/api/tasks/{task_id}/approve")
async def approve_task(task_id: str, request: Request, body: dict = Body(...)):
    if not runner.APPROVAL_SUPPORTED:
        raise HTTPException(501, "Approval is not supported")
    approved, approval_id = body.get("approved"), body.get("approval_id")
    if not isinstance(approved, bool) or (approval_id is not None and not isinstance(approval_id, str)):
        raise HTTPException(400, "Choose Allow or Deny for the active approval.")
    try:
        if runner.is_extension_task(task_id) and request.headers.get("origin") != EXTENSION_ORIGIN:
            raise HTTPException(403, "Approve this action from the Browser Agent extension.")
        pending = runner.approve(task_id, approved, approval_id)
    except KeyError:
        raise HTTPException(404, "Unknown task") from None
    if not pending:
        raise HTTPException(409, "No approval is pending")
    return {"ok": True}


@app.get("/assets/{filename}", include_in_schema=False)
def markdown_asset(filename: str):
    if filename not in {"markdown.js", "markdown.css"}:
        raise HTTPException(404)
    return FileResponse(UI_DIR.parent / "extension" / filename)


app.mount("/", StaticFiles(directory=UI_DIR, html=True, check_dir=False), name="ui")


def serve(port: int = 8765):
    global _port
    _port = port
    uvicorn.run(app, host="127.0.0.1", port=port, log_config=None)
