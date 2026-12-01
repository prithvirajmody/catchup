#!/usr/bin/env python3
"""Fetch the app's front-end libraries (KaTeX, marked, Mermaid, DOMPurify, math.js, fonts) without Node.

    python3 tools/vendor.py          # installs into app/node_modules/ what's missing

Reads the exact versions and sha512 checksums from app/package-lock.json, downloads each package from the npm
registry, verifies it, and unpacks it, which is what `npm ci` would do for these packages. (`cd app && npm ci`
still works if you have Node.)
"""
import base64, hashlib, io, json, sys, tarfile, urllib.request
from pathlib import Path

APP = Path(__file__).resolve().parent.parent / "app"
PACKAGES = ["katex", "marked", "mermaid", "dompurify", "mathjs",
            "@fontsource/inter", "@fontsource/jetbrains-mono", "@fontsource/source-serif-4"]


def install(name, entry, say=print):
    dest = APP / "node_modules" / name
    if (dest / "package.json").exists() and json.loads((dest / "package.json").read_text()).get("version") == entry["version"]:
        return False
    say(f"downloading {name} {entry['version']}…")
    req = urllib.request.Request(entry["resolved"], headers={"User-Agent": "catchup-vendor"})
    with urllib.request.urlopen(req, timeout=120) as r:
        data = r.read()
    algo, want = entry["integrity"].split("-", 1)
    if base64.b64encode(hashlib.new(algo, data).digest()).decode() != want:
        raise SystemExit(f"{name}: checksum mismatch, not installing it")
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for m in tar.getmembers():
            if not (m.isfile() or m.isdir()) or not m.name.startswith("package/"):
                continue
            rel = Path(m.name[len("package/"):])
            if rel.is_absolute() or ".." in rel.parts:
                continue
            target = dest / rel
            if m.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(tar.extractfile(m).read())
    return True


def main(say=print):
    lock = json.loads((APP / "package-lock.json").read_text())["packages"]
    n = sum(install(name, lock[f"node_modules/{name}"], say) for name in PACKAGES)
    say(f"front-end libraries ready ({n} downloaded)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
