"""Opt-in smoke check using the configured AI provider and synthetic pages."""

import argparse
import json
import socket
import tempfile
import threading
import time
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

import uvicorn
from websockets.sync.client import connect

from engine import chats, server
from tests.production_browser_test import DevTools, EXTENSION_ID, ROOT, brave, fixture_server, open_tab


def run(executable):
    with ExitStack() as stack:
        directory = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="browser-agent-live-")))
        stack.enter_context(patch.object(chats, "DB_PATH", directory / "chats.sqlite3"))
        _, site = stack.enter_context(fixture_server())
        listener = stack.enter_context(socket.socket())
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        stack.enter_context(patch.object(server, "_port", port))
        backend = uvicorn.Server(uvicorn.Config(server.app, log_level="error", access_log=False))
        thread = threading.Thread(target=backend.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        stack.callback(thread.join, 5)
        stack.callback(setattr, backend, "should_exit", True)
        deadline = time.monotonic() + 10
        while not backend.started and time.monotonic() < deadline:
            time.sleep(.1)
        assert backend.started, "The isolated engine did not start."
        endpoint = f"http://127.0.0.1:{port}"
        devtools = stack.enter_context(brave(executable, ROOT / "extension", endpoint))
        panel_target = open_tab(devtools, f"chrome-extension://{EXTENSION_ID}/sidepanel.html")
        site_target = open_tab(devtools, site + "/article")
        panel = DevTools(stack.enter_context(connect(panel_target["webSocketDebuggerUrl"])))
        page = DevTools(stack.enter_context(connect(site_target["webSocketDebuggerUrl"])))
        panel.call("Runtime.enable")
        page.call("Page.bringToFront")
        panel.wait("document.body.classList.contains('chat-ready')", 15)

        def ask(prompt, turn):
            panel.evaluate(f"""(() => {{
              const input = document.getElementById('message');
              input.value = {json.dumps(prompt)};
              input.dispatchEvent(new Event('input'));
              input.form.requestSubmit();
            }})()""")
            replies = "document.querySelectorAll('#chat-transcript .assistant')"
            idle = "document.getElementById('stop-task').hidden"
            retry = "!document.getElementById('retry-task').hidden"
            panel.wait(f"({replies}.length >= {turn} || {retry}) && {idle}", 115)
            if panel.evaluate(retry):
                raise AssertionError(panel.evaluate("document.getElementById('task-status').textContent"))
            return panel.evaluate(f"{replies}[{turn - 1}].textContent")

        assert ask("Hi! Please greet me in one sentence.", 1)
        assert panel.evaluate("document.getElementById('task-progress').hidden")
        answer = ask("Summarize the current article. Include the number of solar panels and change in grid demand.", 2)
        assert "24" in answer and "18" in answer, answer
        answer = ask("Fill Project name with Solar renewal. Leave the form open without clicking Send or submitting.", 3)
        assert "verified" in answer.lower(), answer
        assert page.evaluate("document.querySelector('[name=project]').value") == "Solar renewal"
        assert page.evaluate("location.pathname") == "/article"
        answer = ask(f"Open {site}/second in the current tab and tell me the battery capacity.", 4)
        assert "60" in answer and page.evaluate("location.pathname") == "/second", answer
        panel.evaluate("document.getElementById('private-message').checked = true")
        answer = ask("Please reply with just this code: ORCHID-942", 5)
        assert "ORCHID-942" in answer, answer
        assert panel.evaluate("document.getElementById('task-progress').hidden")
        session = chats.sessions()[0]["id"]
        assert len(chats.turns(session)) == 4
        assert not panel.errors, panel.errors
        print("Configured provider and Brave: greeting, article, retained draft, navigation, private history.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", type=Path,
                        default=Path(r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"))
    run(parser.parse_args().browser)
