import json
import os
from contextlib import suppress
from pathlib import Path

import keyring

VERSION = "0.1.0"
KEYRING_SERVICE = "BrowserAgent"
SETTINGS_PATH = Path(os.environ.get("APPDATA") or Path.home()) / "BrowserAgent" / "settings.json"

PROVIDERS = {
    "gemini": {"label": "Google Gemini", "needs_key": True, "needs_base_url": False, "local": False, "default_base_url": "", "default_model": "gemini-3.5-flash"},
    "anthropic": {"label": "Anthropic", "needs_key": True, "needs_base_url": False, "local": False, "default_base_url": "", "default_model": "claude-sonnet-5-5"},
    "openai": {"label": "OpenAI", "needs_key": True, "needs_base_url": False, "local": False, "default_base_url": "https://api.openai.com/v1", "default_model": "gpt-6-luna"},
    "openrouter": {"label": "OpenRouter", "needs_key": True, "needs_base_url": False, "local": False, "default_base_url": "https://openrouter.ai/api/v1", "default_model": "openrouter/free"},
    "ollama": {"label": "Ollama", "needs_key": False, "needs_base_url": True, "local": True, "default_base_url": "http://localhost:11434/v1", "default_model": "qwen2.5:7b"},
    "lmstudio": {"label": "LM Studio", "needs_key": False, "needs_base_url": True, "local": True, "default_base_url": "http://localhost:1234/v1", "default_model": ""},
    "custom": {"label": "Custom OpenAI-compatible", "needs_key": True, "needs_base_url": True, "local": False, "default_base_url": "", "default_model": ""},
}

STT_PROVIDERS = ("auto", "windows", "openai", "gemini")

DEFAULTS = {
    "stt_provider": "auto",
    "provider": "gemini",
    "model": "gemini-3.5-flash",
    "base_url": "",
    "browser_id": "",
    "profile": "",
    "headless": False,
    "shortcut": "ctrl+shift+space",
    "language": "en-IN",
    "setup_done": False,
}


def _known(values):
    return {key: value for key, value in values.items() if key in DEFAULTS}


def load_settings():
    settings = dict(DEFAULTS)
    try:
        stored = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return settings
    if isinstance(stored, dict):
        settings.update(_known(stored))
    return settings


def save_settings(partial):
    settings = load_settings()
    settings.update(_known(partial))
    SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
    SETTINGS_PATH.write_text(json.dumps(settings, indent=2), encoding="utf-8")
    return settings


def get_key(provider):
    try:
        return keyring.get_password(KEYRING_SERVICE, provider)
    except Exception:
        return None


def set_key(provider, key):
    keyring.set_password(KEYRING_SERVICE, provider, key)


def delete_key(provider):
    with suppress(Exception):
        keyring.delete_password(KEYRING_SERVICE, provider)


def public_settings():
    return {**load_settings(), "keys": {provider: bool(get_key(provider)) for provider in PROVIDERS}}


def provider_spec(provider):
    if provider not in PROVIDERS:
        raise ValueError(f"Unknown provider: {provider}")
    return PROVIDERS[provider]


def base_url_for(provider, base_url):
    return base_url or provider_spec(provider)["default_base_url"]
