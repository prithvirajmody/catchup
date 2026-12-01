"""Windows: stop console programs that a window-less process starts from opening terminal windows of their own.

Catch-up's server runs without a console (pythonw), and so do the tools it starts. On Windows, a console program
(python.exe, claude.exe, powershell, ffmpeg) started from such a process gets a brand-new terminal window, which
flashes over the page and steals keystrokes (Catch-up escape #4). Call hide_child_consoles() once at start-up in any
tool that starts programs: it does nothing on macOS and Linux, or when the tool runs in a real terminal.
"""
import os
import shutil
import subprocess


def hide_child_consoles():
    if os.name != "nt" or getattr(subprocess.Popen, "_catchup_hidden", False):
        return
    import ctypes
    if ctypes.windll.kernel32.GetConsoleWindow():  # started from a terminal: children share it, nothing pops up
        return
    base = subprocess.Popen

    class HiddenPopen(base):
        _catchup_hidden = True

        def __init__(self, args, *a, **k):
            # Windows starts only .exe files by bare name (npm's codex is codex.cmd): resolve through PATH.
            if isinstance(args, list) and args and isinstance(args[0], str) and not os.path.dirname(args[0]):
                args = [shutil.which(args[0]) or args[0], *args[1:]]
            k.setdefault("creationflags", subprocess.CREATE_NO_WINDOW)
            super().__init__(args, *a, **k)

    subprocess.Popen = HiddenPopen
