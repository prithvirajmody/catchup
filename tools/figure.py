#!/usr/bin/env python3
"""Run a figure script the tutor wrote (schemdraw circuits, matplotlib drawings) with guard rails.

    .venv/bin/python tools/figure.py courses/<course>/media/<name>.py

The tutor may not run arbitrary Python (lecture text can carry hidden instructions), but drawing a circuit needs a
small script. This runs one from a course's media/ folder with Python audit hooks that refuse network access,
starting programs, loading native code by hand and writing outside that media folder. It is a guard rail for
mistakes and casual misuse, not a sandbox against determined attackers; Catch-up's tutor permissions are the
main boundary (only this runner, not `python -c`, is allowed).
"""
import os
import runpy
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COURSES = (ROOT / "courses").resolve()


def fail(msg):
    print(f"figure.py: {msg}", file=sys.stderr)
    sys.exit(2)


def main(argv):
    if len(argv) != 1:
        fail("usage: figure.py courses/<course>/media/<name>.py")
    script = Path(argv[0]).resolve()
    media = script.parent
    if script.suffix != ".py" or media.name != "media" or media.parent.parent != COURSES or not script.is_file():
        fail(f"only scripts in courses/<course>/media/ can run, not {argv[0]}")
    cache = ROOT / "app" / "cache" / "figure"
    cache.mkdir(parents=True, exist_ok=True)
    os.environ["MPLCONFIGDIR"] = str(cache)  # matplotlib writes its font cache here, not in the home folder
    os.environ["MPLBACKEND"] = "Agg"
    writable = [media, cache, Path(tempfile.gettempdir()).resolve()]

    def inside(path, roots):
        try:
            p = Path(os.fsdecode(path)).resolve()
        except (TypeError, ValueError, OSError):  # ok: an fd or something unresolvable: treated as outside
            return False
        return any(p == r or r in p.parents for r in roots)

    blocked = {"socket.connect", "socket.bind", "socket.sendto", "socket.getaddrinfo", "urllib.Request",
               "subprocess.Popen", "os.system", "os.exec", "os.posix_spawn", "os.spawn", "os.fork", "os.forkpty",
               "os.startfile", "ctypes.dlopen", "ctypes.dlsym", "ctypes.cdata", "ctypes.call_function",
               "webbrowser.open", "os.kill", "sys.addaudithook", "pty.spawn"}

    def hook(event, args):
        if event in blocked:
            raise PermissionError(f"figure scripts can't use {event}")
        if event == "open" and args and len(args) > 1 and args[0] is not None:
            mode, flags = args[1] or "r", args[2] if len(args) > 2 else 0
            wants_write = any(c in str(mode) for c in "wax+") or (isinstance(flags, int) and flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT))
            if wants_write and not inside(args[0], writable):
                raise PermissionError(f"figure scripts can write only in {media}")
        if event in ("os.remove", "os.rename", "os.rmdir", "os.mkdir", "os.chmod", "os.symlink", "os.link",
                     "shutil.rmtree", "shutil.copyfile", "shutil.move", "os.truncate", "os.utime"):
            if not all(inside(a, writable) for a in args[:2] if isinstance(a, (str, bytes, os.PathLike))):
                raise PermissionError(f"figure scripts can change files only in {media}")

    sys.addaudithook(hook)
    os.chdir(media)
    sys.argv = [str(script)]
    runpy.run_path(str(script), run_name="__main__")


if __name__ == "__main__":
    main(sys.argv[1:])
