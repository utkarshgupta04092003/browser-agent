import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock, patch

from engine import runner


SETTINGS = {
    "provider": "gemini",
    "model": "test-model",
    "base_url": "",
    "headless": True,
}


class FakeBrowser:
    def __init__(self, cdp=None):
        self.keep_alive = False
        self._cdp = Mock(return_value=cdp) if cdp else Mock()
        self._daemon_name = Mock(return_value="daemon-1")
        self._local = SimpleNamespace(proc=SimpleNamespace(poll=lambda: None))
        self.started = 0
        self.killed = 0

    async def start(self):
        self.started += 1

    async def kill(self):
        self.killed += 1


class FakeHistory:
    error = None

    @staticmethod
    def final_result():
        return "Completed in the selected tab."


class FakeBrowserAgent:
    def __init__(self, *args, **kwargs):
        self.closed = False
        self.temp_dir = tempfile.TemporaryDirectory()
        self.workspace = Path(self.temp_dir.name)

    async def run(self):
        return FakeHistory()

    async def close(self):
        self.closed = True
        self.temp_dir.cleanup()


class FailingBrowserAgent(FakeBrowserAgent):
    async def run(self):
        raise RuntimeError("The page did not respond.")


class RunnerTests(IsolatedAsyncioTestCase):
    async def asyncTearDown(self):
        await runner._clear_active_browser()

    async def test_desktop_greeting_never_creates_browser(self):
        task = runner._Task()
        plan = runner._TaskPlan(needs_browser=False, reply="Hello. What would you like to do?")

        with patch.object(runner, "load_settings", return_value=SETTINGS), \
             patch.object(runner, "_plan_task", AsyncMock(return_value=plan)), \
             patch.object(runner, "make_browser") as make_browser:
            await runner._run(task, "hello")

        make_browser.assert_not_called()
        self.assertEqual(task.events, [{"type": "done", "text": plan.reply, "result": plan.reply}])

    async def test_extension_greeting_never_dispatches_browser_action(self):
        task = runner._Task()
        plan = runner._TaskPlan(needs_browser=False, reply="Hi. How can I help?")

        with patch.object(runner, "load_settings", return_value=SETTINGS), \
             patch.object(runner, "_plan_task", AsyncMock(return_value=plan)), \
             patch.object(runner, "_extension_action", AsyncMock()) as action:
            await runner._run_extension(task, "hi", current_tab=True)

        action.assert_not_awaited()
        self.assertEqual(task.events, [{"type": "done", "text": plan.reply, "result": plan.reply}])

    async def test_desktop_browser_plan_uses_current_tab_without_opening_another(self):
        task = runner._Task()
        cdp = Mock()
        browser = FakeBrowser(cdp)
        plan = runner._TaskPlan(needs_browser=True)

        with patch.object(runner, "load_settings", return_value=SETTINGS), \
             patch.object(runner, "_plan_task", AsyncMock(return_value=plan)), \
             patch.object(runner, "make_browser", return_value=(browser, None)) as make_browser, \
             patch.object(runner, "Agent", FakeBrowserAgent):
            await runner._run(task, "Find the account settings on this site")

        make_browser.assert_called_once()
        self.assertNotIn("Target.createTarget", [call.args[0] for call in cdp.call_args_list])
        self.assertEqual(browser.started, 1)
        self.assertEqual(task.events[-1]["type"], "done")

    async def test_open_tab_creates_target_and_moves_the_daemon_session(self):
        for new_window in (False, True):
            calls = []

            def cdp(method, **kwargs):
                calls.append((method, kwargs))
                if method == "Target.createTarget":
                    return {"targetId": "target-1"}
                if method == "Target.attachToTarget":
                    return {"sessionId": "session-1"}
                return {}

            browser = FakeBrowser(cdp)
            with patch.object(runner, "_daemon_request") as daemon_request:
                runner._open_tab(browser, new_window)

            self.assertIn(("Target.createTarget", {"url": "about:blank", "newWindow": new_window}), calls)
            self.assertIn(("Target.activateTarget", {"targetId": "target-1"}), calls)
            daemon_request.assert_called_once_with(
                "daemon-1", {"meta": "set_session", "session_id": "session-1", "target_id": "target-1"},
            )

    async def test_failed_run_keeps_a_running_browser(self):
        task = runner._Task()
        browser = FakeBrowser()
        plan = runner._TaskPlan(needs_browser=True)

        with patch.object(runner, "load_settings", return_value={**SETTINGS, "headless": False}), \
             patch.object(runner, "_plan_task", AsyncMock(return_value=plan)), \
             patch.object(runner, "make_browser", return_value=(browser, None)), \
             patch.object(runner, "make_llm"), \
             patch.object(runner, "Agent", FailingBrowserAgent):
            await runner._run(task, "Open the project dashboard")

        self.assertEqual(task.events[-1], {"type": "error", "text": "The page did not respond."})
        self.assertIs(runner._active_browser, browser)
        self.assertEqual(browser.killed, 0)

    async def test_desktop_reuses_one_browser_for_successive_tasks_with_same_saved_settings(self):
        settings = {**SETTINGS, "headless": False, "browser_id": "brave", "profile": "Default"}
        browser = FakeBrowser()
        plan = runner._TaskPlan(needs_browser=True)

        with patch.object(runner, "load_settings", return_value=settings), \
             patch.object(runner, "_plan_task", AsyncMock(return_value=plan)), \
             patch.object(runner, "make_browser", return_value=(browser, None)) as make_browser, \
             patch.object(runner, "Agent", FakeBrowserAgent):
            await runner._run(runner._Task(), "Open the project dashboard")
            await runner._run(runner._Task(), "Check the notifications")

        make_browser.assert_called_once()
        self.assertIs(runner._active_browser, browser)
        self.assertEqual(browser.killed, 0)

    async def test_desktop_replaces_active_browser_when_saved_profile_changes(self):
        first_settings = {**SETTINGS, "headless": False, "browser_id": "brave", "profile": "Default"}
        second_settings = {**SETTINGS, "headless": False, "browser_id": "brave", "profile": "Profile 1"}
        first_browser = FakeBrowser()
        second_browser = FakeBrowser()
        plan = runner._TaskPlan(needs_browser=True)

        with patch.object(runner, "load_settings", side_effect=(first_settings, second_settings)), \
             patch.object(runner, "_plan_task", AsyncMock(return_value=plan)), \
             patch.object(runner, "make_browser", side_effect=((first_browser, None), (second_browser, None))) as make_browser, \
             patch.object(runner, "Agent", FakeBrowserAgent):
            await runner._run(runner._Task(), "Open the project dashboard")
            await runner._run(runner._Task(), "Check the notifications")

        self.assertEqual(make_browser.call_count, 2)
        self.assertEqual(first_browser.killed, 1)
        self.assertIs(runner._active_browser, second_browser)
