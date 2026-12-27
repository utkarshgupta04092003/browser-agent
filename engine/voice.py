import asyncio
import base64
import os
import re
import subprocess
import tempfile
from contextlib import suppress

import httpx

from .config import base_url_for, get_key

GEMINI_GENERATE_URL = "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent"
GEMINI_MODEL = "gemini-3.5-flash"
LANGUAGE_TAG = re.compile(r"[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*")
CLOUD_TIMEOUT = 60
WINDOWS_SPEECH_TIMEOUT = 30

WINDOWS_SPEECH_SCRIPT = """
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
try { $engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new([Globalization.CultureInfo]$env:BA_LANGUAGE) }
catch { $engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new() }
$engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
$engine.SetInputToWaveFile($env:BA_WAV)
$texts = @()
while ($result = $engine.Recognize()) { $texts += $result.Text }
$engine.Dispose()
$texts -join ' '
"""


async def transcribe(wav, settings):
    choice = settings.get("stt_provider", "auto")
    provider = settings.get("provider") if choice == "auto" else choice
    language = settings.get("language") or "en-US"
    key = get_key(provider) if provider in ("openai", "gemini") else None
    if choice in ("openai", "gemini") and not key:
        raise ValueError(f"Add an API key for {'OpenAI' if choice == 'openai' else 'Gemini'} in voice settings.")
    if provider == "openai" and key:
        base_url = settings.get("base_url") if settings.get("provider") == "openai" else None
        return await _openai(wav, language, key, base_url_for("openai", base_url))
    if provider == "gemini" and key:
        return await _gemini(wav, language, key)
    return await _windows(wav, language)


async def _openai(wav, language, key, base_url):
    async with httpx.AsyncClient(timeout=CLOUD_TIMEOUT) as client:
        response = await client.post(
            base_url.rstrip("/") + "/audio/transcriptions",
            headers={"Authorization": f"Bearer {key}"},
            files={"file": ("audio.wav", wav, "audio/wav")},
            data={"model": "gpt-transcribe", "languages[]": [language.split("-")[0]]},
        )
    response.raise_for_status()
    return response.json()["text"].strip()


async def _gemini(wav, language, key):
    body = {"contents": [{"parts": [
        {"inline_data": {"mime_type": "audio/wav", "data": base64.b64encode(wav).decode("ascii")}},
        {"text": f"Transcribe this audio verbatim in language {language}. Return only the transcript."},
    ]}]}
    async with httpx.AsyncClient(timeout=CLOUD_TIMEOUT) as client:
        response = await client.post(GEMINI_GENERATE_URL.format(GEMINI_MODEL), headers={"x-goog-api-key": key}, json=body)
    response.raise_for_status()
    parts = response.json()["candidates"][0]["content"]["parts"]
    return "".join(part.get("text", "") for part in parts).strip()


async def _windows(wav, language):
    if not LANGUAGE_TAG.fullmatch(language):
        language = "en-US"
    fd, path = tempfile.mkstemp(suffix=".wav")
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(wav)
        process = await asyncio.create_subprocess_exec(
            "powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand",
            base64.b64encode(WINDOWS_SPEECH_SCRIPT.encode("utf-16-le")).decode("ascii"),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env={**os.environ, "BA_WAV": path, "BA_LANGUAGE": language},
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), WINDOWS_SPEECH_TIMEOUT)
        except TimeoutError:
            with suppress(ProcessLookupError):
                process.kill()
            await process.wait()
            raise RuntimeError("Speech recognition timed out") from None
    finally:
        with suppress(OSError):
            os.remove(path)
    if process.returncode:
        raise RuntimeError(stderr.decode("utf-8", "replace").strip() or f"Speech recognition exited with code {process.returncode}")
    return stdout.decode("utf-8-sig").strip()
