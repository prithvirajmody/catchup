#!/usr/bin/env python3
"""Start the local tutor service and open it, or serve with desktop-safe PATHs."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

APP = Path(__file__).resolve().parent
URL = "http://127.0.0.1:8795"


def serve():
    # Desktop/systemd sessions do not source bashrc or nvm.sh.
    home = Path.home()
    node_bins = sorted(
        (home / ".nvm/versions/node").glob("v*/bin"),
        key=lambda p: tuple(map(int, re.findall(r"\d+", p.parent.name))),
        reverse=True,
    )
    paths = [str(home / ".local/bin"), *map(str, node_bins), os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin")]
    os.environ["PATH"] = os.pathsep.join(paths)
    os.chdir(APP.parent)
    os.execv(sys.executable, [sys.executable, str(APP / "server.py")])


def ready():
    try:
        # Local requests must not go through a shell's HTTP proxy.
        with build_opener(ProxyHandler({})).open(URL + "/api/health", timeout=1) as r:
            return json.load(r).get("app") == "catchup"
    except (URLError, OSError, ValueError):
        return False


def launch(open_browser=True):
    try:
        if not ready():
            subprocess.run(["systemctl", "--user", "start", "catchup.service"], check=True, timeout=20)
        deadline = time.monotonic() + 10
        while not ready():
            if time.monotonic() > deadline:
                raise RuntimeError("Catch-up did not start. Check: journalctl --user -u catchup.service -n 30")
            time.sleep(0.15)
        if open_browser:
            subprocess.run(["xdg-open", URL], check=True, timeout=20)
        print(URL)
    except (OSError, RuntimeError, subprocess.SubprocessError) as e:
        message = str(e)
        print(message, file=sys.stderr)
        if os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
            try:
                subprocess.run(["notify-send", "Catch-up could not start", message], timeout=5)
            except (OSError, subprocess.SubprocessError):
                pass
        return 1
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--serve", action="store_true", help="Run the server (used by systemd)")
    parser.add_argument("--no-open", action="store_true", help="Start the service without opening a browser")
    args = parser.parse_args()
    if args.serve:
        serve()
    sys.exit(launch(not args.no_open))
