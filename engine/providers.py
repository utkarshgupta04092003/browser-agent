import asyncio
import logging
from time import monotonic
from urllib.parse import quote

import httpx
import pydantic_ai
from browser_use import ChatAnthropic, ChatGoogle, ChatOpenAI

from .config import base_url_for, get_key, provider_spec

logger = logging.getLogger("browser_agent.provider_tests")

GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models"
ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models"


def make_llm(provider, model, base_url, key=None):
    spec = provider_spec(provider)
    if key is None:
        key = get_key(provider)
    if spec["local"] or not key:
        key = "local"
    model = model or spec["default_model"]
    if provider == "gemini":
        return ChatGoogle(model, api_key=key)
    if provider == "anthropic":
        return ChatAnthropic(model, api_key=key)
    return ChatOpenAI(model, base_url=base_url_for(provider, base_url) or None, api_key=key)


def _error_text(error, key):
    text = str(error) or type(error).__name__
    return text.replace(key, "***") if key else text


async def _get_json(client, url, headers=None, params=None):
    response = await client.get(url, headers=headers, params=params)
    response.raise_for_status()
    return response.json()


async def _fetch_models(provider, base_url, key):
    async with httpx.AsyncClient(timeout=15) as client:
        if provider == "gemini":
            data = await _get_json(client, GEMINI_MODELS_URL, {"x-goog-api-key": key or ""}, {"pageSize": 1000})
            return [
                model["name"].removeprefix("models/")
                for model in data.get("models", [])
                if "generateContent" in model.get("supportedGenerationMethods", [])
            ]
        if provider == "anthropic":
            headers = {"x-api-key": key or "", "anthropic-version": "2023-06-01"}
            data = await _get_json(client, ANTHROPIC_MODELS_URL, headers, {"limit": 1000})
            return [model["id"] for model in data.get("data", [])]
        if provider == "ollama":
            data = await _get_json(client, _ollama_url(base_url, "tags"))
            return [model["name"] for model in data.get("models", [])]
        headers = {"Authorization": f"Bearer {key}"} if key else None
        data = await _get_json(client, base_url.rstrip("/") + "/models", headers)
        return [model["id"] for model in data.get("data", [])]


async def list_models(provider, base_url):
    key = get_key(provider)
    try:
        models = await _fetch_models(provider, base_url_for(provider, base_url), key)
    except Exception as error:
        return {"models": [], "error": _error_text(error, key)}
    return {"models": sorted(models)}


def _ollama_url(base_url, endpoint):
    return base_url.rstrip("/").removesuffix("/v1") + f"/api/{endpoint}"


async def _test_connection(provider, model, base_url, key):
    prompt = "Reply with OK."
    async with httpx.AsyncClient(timeout=25) as client:
        if provider == "ollama":
            response = await client.post(_ollama_url(base_url_for(provider, base_url), "chat"), json={
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "stream": False,
                "think": False,
                "options": {"num_predict": 8},
            })
        else:
            model = quote(model.removeprefix("models/"), safe="")
            response = await client.post(
                f"{GEMINI_MODELS_URL}/{model}:generateContent",
                headers={"x-goog-api-key": key or ""},
                json={
                    "contents": [{"parts": [{"text": prompt}]}],
                    "generationConfig": {"maxOutputTokens": 512},
                },
            )
        response.raise_for_status()
        data = response.json()
    if provider == "ollama":
        has_reply = bool(data.get("message", {}).get("content", "").strip())
    else:
        has_reply = any(
            part.get("text", "").strip() and not part.get("thought", False)
            for candidate in data.get("candidates", [])
            for part in candidate.get("content", {}).get("parts", [])
        )
    if not has_reply:
        raise ValueError("The model returned no text. Try a different model.")


async def test_provider(provider, model, base_url, key=None):
    started = monotonic()
    if not model or not model.strip():
        return {"ok": False, "error": "Select a model before testing."}
    logger.info("Connection test started provider=%r model=%r", provider, model)
    try:
        if key is None:
            key = get_key(provider)
        if provider in ("ollama", "gemini"):
            await asyncio.wait_for(_test_connection(provider, model, base_url, key), 30)
        else:
            llm = make_llm(provider, model, base_url, key)
            agent = pydantic_ai.Agent(llm.pydantic_model(), model_settings=llm.model_settings())
            await asyncio.wait_for(agent.run("Reply with OK"), 30)
    except (TimeoutError, httpx.TimeoutException):
        logger.warning("Connection test timed out provider=%r model=%r duration=%.2fs",
                       provider, model, monotonic() - started)
        return {"ok": False, "error": "The model did not respond in time. Try again or select a faster model."}
    except httpx.HTTPStatusError as error:
        status = error.response.status_code
        logger.warning("Connection test rejected provider=%r model=%r duration=%.2fs status=%d",
                       provider, model, monotonic() - started, status)
        messages = {
            401: "Check your API key.",
            403: "Check your API key and model permissions.",
            404: "Check the selected model and server address.",
            429: "Check your API quota or try again later.",
        }
        detail = messages.get(status, "Check the provider settings and try again.")
        return {"ok": False, "error": f"Provider returned HTTP {status}. {detail}"}
    except Exception as error:
        logger.warning("Connection test failed provider=%r model=%r duration=%.2fs error_type=%s",
                       provider, model, monotonic() - started, type(error).__name__)
        return {"ok": False, "error": _error_text(error, key)}
    logger.info("Connection test succeeded provider=%r model=%r duration=%.2fs",
                provider, model, monotonic() - started)
    return {"ok": True}
