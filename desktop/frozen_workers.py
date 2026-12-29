import runpy
import sys


WORKER_MODULES = {"browser_harness.daemon", "browser_use.repl.worker"}


def run_worker():
    args = sys.argv[1:]
    if args[:1] == ["-P"]:
        args = args[1:]
    if len(args) >= 2 and args[0] == "-m" and args[1] in WORKER_MODULES:
        sys.argv = args[1:]
        runpy.run_module(args[1], run_name="__main__", alter_sys=True)
        raise SystemExit(0)
    if len(args) >= 2 and args[0] == "-c":
        from browser_use.browser.local import WATCHDOG

        if args[1] == WATCHDOG:
            sys.argv = ["-c", *args[2:]]
            exec(compile(WATCHDOG, "<browser-watchdog>", "exec"), {"__name__": "__main__"})
            raise SystemExit(0)
    raise SystemExit("Unsupported Browser Agent argument")
