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


WIN = os.name == "nt"


def server_path():
    """PATH for the server: desktop/systemd sessions don't source bashrc or nvm.sh, and Windows shortcuts may predate
    the PATH entries the Claude Code and uv installers added."""
    home = Path.home()
    node_bins = sorted(
        (home / ".nvm/versions/node").glob("v*/bin"),
        key=lambda p: tuple(map(int, re.findall(r"\d+", p.parent.name))),
        reverse=True,
    )
    extra = [str(home / ".local/bin"), *map(str, node_bins)]
    if WIN:
        extra.append(str(Path(os.environ.get("APPDATA", home)) / "npm"))  # where npm puts codex.cmd
    else:
        extra += ["/opt/homebrew/bin", "/usr/local/bin"]
    return os.pathsep.join([*extra, os.environ.get("PATH", "/usr/bin:/bin")])


def serve():
    os.environ["PATH"] = server_path()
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
    if WIN:  # no console window, in UTF-8 mode, and not tied to the window that started it
        exe = Path(sys.executable)
        exe = exe.with_name("pythonw.exe") if exe.with_name("pythonw.exe").exists() else exe
        subprocess.Popen([str(exe), "-X", "utf8", str(APP / "server.py")], cwd=APP.parent, stdin=subprocess.DEVNULL,
                         stdout=log, stderr=log, env=dict(os.environ, PATH=server_path(), PYTHONUTF8="1"),
                         creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
                         | subprocess.CREATE_NO_WINDOW)
        return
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
        deadline = time.monotonic() + 30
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
        log = APP / "server.log"
        if log.exists():  # the reason is usually at the end of the server's log
            print("".join(log.read_text(errors="replace").splitlines(True)[-15:]), file=sys.stderr)
        if not open_browser:  # started from a script or terminal: no dialog to wait on
            return 1
        if WIN:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, message, "Catch-up could not start", 0x10)
        elif sys.platform == "darwin":
            try:
                subprocess.run(["osascript", "-e", f"display alert \"Catch-up could not start\" message {json.dumps(message)}"],
                               timeout=300, check=False)
            except subprocess.SubprocessError:  # ok: the error was already printed; the dialog is a courtesy
                pass
        elif os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
            try:
                subprocess.run(["notify-send", "Catch-up could not start", message], timeout=5)
            except (OSError, subprocess.SubprocessError):  # ok: the error was already printed; the notification is a courtesy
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
