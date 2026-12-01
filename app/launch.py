#!/usr/bin/env python3
"""Start Catch-up and open it in the browser (what the app-menu launcher runs), or serve with desktop-safe PATHs.

On Linux with the user service installed it uses systemd; otherwise it starts the server in the background itself.
On the first run (no profile.json yet) it opens the setup page.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import webbrowser
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

APP = Path(__file__).resolve().parent
URL = "http://127.0.0.1:" + os.environ.get("CATCHUP_PORT", "8795")


def serve():
    # Desktop/systemd sessions do not source bashrc or nvm.sh.
    home = Path.home()
    node_bins = sorted(
        (home / ".nvm/versions/node").glob("v*/bin"),
        key=lambda p: tuple(map(int, re.findall(r"\d+", p.parent.name))),
        reverse=True,
    )
    paths = [str(home / ".local/bin"), *map(str, node_bins), "/opt/homebrew/bin", "/usr/local/bin",
             os.environ.get("PATH", "/usr/bin:/bin")]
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


UNIT = Path.home() / ".config/systemd/user/catchup.service"


def start_background():
    """Run the server detached from this process, logging to app/server.log."""
    log = open(APP / "server.log", "ab")
    subprocess.Popen([sys.executable, str(APP / "launch.py"), "--serve"], cwd=APP.parent, stdin=subprocess.DEVNULL,
                     stdout=log, stderr=log, start_new_session=True)


def launch(open_browser=True):
    try:
        # Use the user service only if it runs this install (another copy of Catch-up may have installed it).
        service = sys.platform != "darwin" and UNIT.exists() and f"{APP}/launch.py" in UNIT.read_text().replace("%h", str(Path.home()))
        if not ready():
            if service:
                subprocess.run(["systemctl", "--user", "start", "catchup.service"], check=True, timeout=20)
            else:
                start_background()
        deadline = time.monotonic() + 15
        while not ready():
            if time.monotonic() > deadline:
                raise RuntimeError("Catch-up did not start. Check: " + ("journalctl --user -u catchup.service -n 30"
                                                                         if service else str(APP / "server.log")))
            time.sleep(0.15)
        url = URL if (APP.parent / "profile.json").exists() else URL + "/setup"
        if open_browser:
            webbrowser.open(url)
        print(url)
    except (OSError, RuntimeError, subprocess.SubprocessError) as e:
        message = str(e)
        print(message, file=sys.stderr)
        if sys.platform == "darwin":
            subprocess.run(["osascript", "-e", f"display alert \"Catch-up could not start\" message {json.dumps(message)}"],
                           timeout=60, check=False)
        elif os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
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
