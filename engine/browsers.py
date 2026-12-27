import json
import os
import re
import subprocess
import winreg
from pathlib import Path

from browser_use import Browser
from browser_use.browser.local import copy_profile

NAMES = {
    "chrome": "Google Chrome",
    "edge": "Microsoft Edge",
    "brave": "Brave",
    "opera": "Opera",
    "vivaldi": "Vivaldi",
    "chromium": "Chromium",
    "firefox": "Firefox",
}
EXES = ("chrome.exe", "msedge.exe", "brave.exe", "opera.exe", "launcher.exe", "vivaldi.exe", "firefox.exe")
INSTALL_PATHS = (
    r"Google\Chrome\Application\chrome.exe",
    r"Microsoft\Edge\Application\msedge.exe",
    r"BraveSoftware\Brave-Browser\Application\brave.exe",
    r"Opera\launcher.exe",
    r"Programs\Opera\launcher.exe",
    r"Vivaldi\Application\vivaldi.exe",
    r"Chromium\Application\chrome.exe",
    r"Mozilla Firefox\firefox.exe",
)
START_MENU = (r"SOFTWARE\Clients\StartMenuInternet", r"SOFTWARE\WOW6432Node\Clients\StartMenuInternet")
APP_PATHS = (
    r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths",
    r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths",
)

_cache = None


def _env(name):
    return Path(os.environ.get(name, ""))


def _user_data_dir(browser_id):
    return {
        "chrome": _env("LOCALAPPDATA") / "Google" / "Chrome" / "User Data",
        "edge": _env("LOCALAPPDATA") / "Microsoft" / "Edge" / "User Data",
        "brave": _env("LOCALAPPDATA") / "BraveSoftware" / "Brave-Browser" / "User Data",
        "vivaldi": _env("LOCALAPPDATA") / "Vivaldi" / "User Data",
        "chromium": _env("LOCALAPPDATA") / "Chromium" / "User Data",
        "opera": _env("APPDATA") / "Opera Software" / "Opera Stable",
    }.get(browser_id)


def _subkeys(hive, path):
    try:
        with winreg.OpenKey(hive, path) as key:
            return [winreg.EnumKey(key, i) for i in range(winreg.QueryInfoKey(key)[0])]
    except OSError:
        return []


def _default_value(hive, path):
    try:
        with winreg.OpenKey(hive, path) as key:
            return str(winreg.QueryValueEx(key, "")[0])
    except OSError:
        return None


def _registry_values():
    for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
        for base in START_MENU:
            for client in _subkeys(hive, base):
                yield _default_value(hive, rf"{base}\{client}\shell\open\command")
        for base in APP_PATHS:
            for exe in EXES:
                yield _default_value(hive, rf"{base}\{exe}")


def _candidates():
    for value in _registry_values():
        match = value and re.match(r'\s*"?([^"]*?\.exe)', value, re.IGNORECASE)
        if match:
            yield os.path.expandvars(match[1])
    for root in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
        if os.environ.get(root):
            for rel in INSTALL_PATHS:
                yield str(_env(root) / rel)


def _classify(path):
    lowered = path.lower()
    exe = os.path.basename(lowered)
    if exe == "chrome.exe":
        return "chromium" if "chromium" in lowered else "chrome"
    if exe in ("opera.exe", "launcher.exe"):
        return "opera" if "opera" in lowered else None
    return {"msedge.exe": "edge", "brave.exe": "brave", "vivaldi.exe": "vivaldi", "firefox.exe": "firefox"}.get(exe)


def _profiles(browser_id):
    root = _user_data_dir(browser_id)
    if root is None:
        return []
    try:
        cache = json.loads((root / "Local State").read_text(encoding="utf-8"))["profile"]["info_cache"]
        return [{"id": directory, "name": info["name"]} for directory, info in cache.items()]
    except Exception:
        return []


def _scan():
    found, seen = [], set()
    for path in _candidates():
        path = os.path.abspath(path)
        key = os.path.normcase(path)
        browser_id = _classify(path)
        if key in seen or browser_id is None or not os.path.isfile(path):
            continue
        seen.add(key)
        found.append({
            "id": browser_id,
            "name": NAMES[browser_id],
            "path": path,
            "supported": browser_id != "firefox",
            "profiles": _profiles(browser_id),
        })
    return found


def detect(refresh=False):
    global _cache
    if _cache is None or refresh:
        _cache = _scan()
    return _cache


def open_chrome_window(settings, url):
    chrome = next((browser for browser in detect() if browser["id"] == "chrome"), None)
    if chrome is None:
        raise RuntimeError("Google Chrome is unavailable. Choose an installed browser in settings.")
    args = [chrome["path"], "--new-window"]
    profile = settings.get("profile")
    if profile:
        if profile not in {item["id"] for item in _profiles("chrome")}:
            raise ValueError("The selected Chrome profile was not found.")
        args.append(f"--profile-directory={profile}")
    subprocess.Popen([*args, url])


def make_browser(settings, profile_copy_dir=None):
    headless = bool(settings.get("headless"))
    supported = [b for b in detect() if b["supported"]]
    if not supported:
        return Browser("chromium", headless=headless), "No supported browser found; using browser-use's default local browser."
    browser_id = settings.get("browser_id")
    chosen = next((b for b in supported if b["id"] == browser_id), None)
    if browser_id and chosen is None:
        raise RuntimeError("The selected browser is unavailable. Choose an installed browser in settings.")
    chosen = chosen or supported[0]
    profile = settings.get("profile")
    if profile and chosen["id"] == "chrome":
        return Browser("chrome", profile=profile, headless=headless), None
    if profile and chosen["id"] in ("brave", "edge"):
        if profile_copy_dir is None:
            raise ValueError("A temporary profile directory is required.")
        root = _user_data_dir(chosen["id"])
        if profile not in {item["id"] for item in _profiles(chosen["id"])}:
            raise ValueError(f"Selected {chosen['name']} profile was not found.")
        destination = Path(profile_copy_dir)
        try:
            copy_profile(root, profile, destination)
        except RuntimeError as error:
            raise RuntimeError(f"Close {chosen['name']} completely and try again. The profile cookies are locked.") from error
        if profile != "Default":
            (destination / profile).rename(destination / "Default")
        return Browser("chromium", executable_path=chosen["path"],
                       user_data_dir=destination, headless=headless), None
    warning = f"Could not use your {chosen['name']} profile; using a fresh browser profile." if profile else None
    return Browser("chromium", executable_path=chosen["path"], headless=headless), warning
