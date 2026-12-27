import ctypes
import ctypes.wintypes
import json
import os
import socket
import sys
import threading
import time
import urllib.request
import winreg

import keyboard
import pystray
import webview
from PIL import Image, ImageDraw

BASE_URL = "http://127.0.0.1:8765"
INSTANCE_PORT = 8766
DEFAULT_SHORTCUT = "ctrl+shift+space"
BAR_WIDTH = 640
BAR_MIN_HEIGHT = 40
BAR_MAX_HEIGHT = 600
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_VALUE = "BrowserAgent"

bar = None
bar_visible = False
bar_positioned = False
bar_height = 42
pages = {}
icon = None
shortcut_handler = None
console_handler = None


def get_json(path, timeout=2):
    with urllib.request.urlopen(BASE_URL + path, timeout=timeout) as response:
        return json.loads(response.read())


def engine_up():
    try:
        with urllib.request.urlopen(BASE_URL + "/api/health", timeout=1) as response:
            return response.status == 200
    except OSError:
        return False


def wait_for_engine():
    deadline = time.monotonic() + 30
    while not engine_up():
        if time.monotonic() > deadline:
            sys.exit("Browser Agent engine did not start")
        time.sleep(0.2)


def screen_under_cursor():
    point = ctypes.wintypes.POINT()
    ctypes.windll.user32.GetCursorPos(ctypes.byref(point))
    for screen in webview.screens:
        if screen.x <= point.x < screen.x + screen.width and screen.y <= point.y < screen.y + screen.height:
            return screen
    return webview.screens[0]


def set_bar_bounds(center):
    user32 = ctypes.windll.user32
    hwnd = bar.native.Handle.ToInt32()
    scale = user32.GetDpiForWindow(hwnd) / 96
    width, height = round(BAR_WIDTH * scale), round(bar_height * scale)
    screen = screen_under_cursor()
    flags = 0x0014 if center else 0x0016
    user32.SetWindowPos(hwnd, None, screen.x + (screen.width - width) // 2, screen.y + screen.height // 8, width, height, flags)
    gdi32 = ctypes.windll.gdi32
    gdi32.CreateRoundRectRgn.restype = ctypes.wintypes.HRGN
    user32.SetWindowRgn.argtypes = (ctypes.wintypes.HWND, ctypes.wintypes.HRGN, ctypes.wintypes.BOOL)
    gdi32.DeleteObject.argtypes = (ctypes.wintypes.HGDIOBJ,)
    diameter = round(44 * scale)
    region = gdi32.CreateRoundRectRgn(0, 0, width + 1, height + 1, diameter, diameter)
    if region and not user32.SetWindowRgn(hwnd, region, True):
        gdi32.DeleteObject(region)


def show_bar():
    global bar_visible, bar_positioned
    bar_visible = True
    bar.show()
    set_bar_bounds(not bar_positioned)
    bar_positioned = True
    bar.evaluate_js("var e=document.querySelector('textarea,input');if(e)e.focus()")
    bar_visible = True


def hide_bar():
    global bar_visible
    bar.hide()
    bar_visible = False


def toggle_bar():
    if bar_visible:
        hide_bar()
    else:
        show_bar()


def register_shortcut():
    global shortcut_handler
    try:
        shortcut = get_json("/api/settings").get("shortcut") or DEFAULT_SHORTCUT
    except (OSError, ValueError):
        shortcut = DEFAULT_SHORTCUT
    if shortcut_handler is not None:
        keyboard.remove_hotkey(shortcut_handler)
    try:
        shortcut_handler = keyboard.add_hotkey(shortcut, toggle_bar)
    except ValueError:
        shortcut_handler = keyboard.add_hotkey(DEFAULT_SHORTCUT, toggle_bar)


def open_page(view):
    if view in pages:
        pages[view].show()
        return
    window = webview.create_window(
        "Browser Agent", f"{BASE_URL}/?view={view}", width=900, height=720, js_api=Api()
    )

    def on_closed():
        pages.pop(view, None)
        register_shortcut()

    window.events.closed += on_closed
    pages[view] = window


class Api:
    def resize(self, height):
        global bar_height
        bar_height = max(BAR_MIN_HEIGHT, min(int(height), BAR_MAX_HEIGHT))
        if bar_visible:
            set_bar_bounds(False)

    def hide(self):
        hide_bar()

    def finish_setup(self):
        register_shortcut()
        window = pages.get("setup")
        if window is not None:
            window.destroy()
        show_bar()

    def reset_microphone_permission(self):
        from System import Action
        from System.Threading.Tasks import Task
        from Microsoft.Web.WebView2.Core import CoreWebView2PermissionKind, CoreWebView2PermissionState

        completed = threading.Event()
        errors = []

        def reset():
            try:
                profile = bar.native.webview.CoreWebView2.Profile
                task = profile.SetPermissionStateAsync(
                    CoreWebView2PermissionKind.Microphone, BASE_URL, CoreWebView2PermissionState.Default
                )

                def finish(result):
                    if result.IsFaulted:
                        errors.append(str(result.Exception))
                    elif result.IsCanceled:
                        errors.append("Permission reset was cancelled.")
                    completed.set()

                task.ContinueWith(Action[Task](finish))
            except Exception as error:
                errors.append(str(error))
                completed.set()

        bar.native.BeginInvoke(Action(reset))
        if not completed.wait(10):
            raise RuntimeError("Microphone permission reset timed out.")
        if errors:
            raise RuntimeError(errors[0])
        return True

    def open_microphone_settings(self):
        os.startfile("ms-settings:privacy-microphone")

    def open_settings(self):
        open_page("settings")

    def open_setup(self):
        open_page("setup")


def login_command():
    if getattr(sys, "frozen", False):
        return f'"{sys.executable}"'
    return f'"{sys.executable}" "{os.path.abspath(__file__)}"'


def login_enabled():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
            winreg.QueryValueEx(key, RUN_VALUE)
        return True
    except FileNotFoundError:
        return False


def toggle_login():
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as key:
        if login_enabled():
            winreg.DeleteValue(key, RUN_VALUE)
        else:
            winreg.SetValueEx(key, RUN_VALUE, 0, winreg.REG_SZ, login_command())


def quit_app():
    if icon is not None:
        icon.stop()
    os._exit(0)


def enable_console_interrupt():
    global console_handler
    if not ctypes.windll.kernel32.GetConsoleWindow():
        return
    handler_type = ctypes.WINFUNCTYPE(ctypes.wintypes.BOOL, ctypes.wintypes.DWORD)

    def on_console_event(event):
        if event not in (0, 1):
            return False
        threading.Thread(target=quit_app, daemon=True).start()
        return True

    console_handler = handler_type(on_console_event)
    ctypes.windll.kernel32.SetConsoleCtrlHandler(console_handler, True)


def tray_image():
    image = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    ImageDraw.Draw(image).ellipse((4, 4, 60, 60), fill=(79, 70, 229, 255))
    return image


def accept_show_requests(listener):
    while True:
        connection, _ = listener.accept()
        connection.close()
        show_bar()


def claim_single_instance():
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        listener.bind(("127.0.0.1", INSTANCE_PORT))
    except OSError:
        listener.close()
        with socket.create_connection(("127.0.0.1", INSTANCE_PORT), timeout=2) as client:
            client.sendall(b"show")
        sys.exit(0)
    listener.listen()
    return listener


def main():
    global bar, icon
    if not getattr(sys, "frozen", False):
        sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    if sys.stdout is None or sys.stderr is None:
        sys.stdout = sys.stderr = open(os.devnull, "w")

    enable_console_interrupt()
    listener = claim_single_instance()

    from engine.server import serve

    threading.Thread(target=serve, kwargs={"port": 8765}, daemon=True).start()
    wait_for_engine()
    settings = get_json("/api/settings")

    bar = webview.create_window(
        "Browser Agent",
        f"{BASE_URL}/?view=bar",
        width=BAR_WIDTH,
        height=bar_height,
        min_size=(BAR_WIDTH, BAR_MIN_HEIGHT),
        frameless=True,
        transparent=True,
        on_top=True,
        easy_drag=False,
        resizable=False,
        hidden=True,
        js_api=Api(),
    )
    def close_bar():
        hide_bar()
        return False

    bar.events.closing += close_bar
    bar.events.loaded += lambda: bar_visible or hide_bar()
    if not settings.get("setup_done"):
        open_page("setup")

    threading.Thread(target=accept_show_requests, args=(listener,), daemon=True).start()

    icon = pystray.Icon(
        "BrowserAgent",
        tray_image(),
        "Browser Agent",
        pystray.Menu(
            pystray.MenuItem("Ask Browser Agent", lambda: show_bar(), default=True),
            pystray.MenuItem("Settings", lambda: open_page("settings")),
            pystray.MenuItem("Open at login", lambda: toggle_login(), checked=lambda item: login_enabled()),
            pystray.MenuItem("Quit Browser Agent", lambda: quit_app()),
        ),
    )
    icon.run_detached()

    register_shortcut()
    webview.start()


if __name__ == "__main__":
    main()
