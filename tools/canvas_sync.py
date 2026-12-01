#!/usr/bin/env python3
"""Pull your Canvas courses into courses/: list them, download new lecture files, extract their text.

    .venv/bin/python tools/canvas_sync.py --list           # your active Canvas courses, with ids
    .venv/bin/python tools/canvas_sync.py                  # sync the courses chosen in profile.json
    .venv/bin/python tools/canvas_sync.py --course 12345   # just this course (repeatable)

It drives the same signed-in Chrome as tools/canvas.py (opening the sign-in window if needed), so it works
behind university SSO and two-factor without ever seeing a password. Read-only: it only GETs from Canvas.
Incremental: only files that are new or changed on Canvas are downloaded and re-extracted.
"""
import argparse, base64, datetime, json, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import canvas  # noqa: E402
import sync    # noqa: E402

CRAWL_JS = (Path(__file__).resolve().parent / "canvas_crawl.js").read_text()
CHUNK = 1_500_000  # base64 characters pulled per DevTools call


def signed_in_tab(wait):
    tab, user = canvas.ensure_login(wait)
    if not tab:
        raise canvas.CanvasError(f"still signed out after {wait} s: finish signing in in the Chrome window, then retry")
    return tab, user


def list_courses(wait=300):
    """Active courses: [{id, name, course_code, term, current}] with current-term courses first."""
    data = canvas.get("/api/v1/courses?enrollment_state=active&include[]=term&per_page=100", wait)
    if data is None:
        raise canvas.CanvasError("Canvas is signed out: sign in to Canvas first, then try again")
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    out = []
    for c in data:
        if not c.get("id") or c.get("access_restricted_by_date") or not c.get("name"):
            continue
        term = c.get("term") or {}
        ended = bool(term.get("end_at")) and term["end_at"] < now
        out.append({"id": c["id"], "name": c["name"], "course_code": c.get("course_code") or c["name"],
                    "term": term.get("name") or "", "current": not ended})
    return sorted(out, key=lambda c: (not c["current"], c["course_code"]))


def _poll(tid, expr, limit, every=1.0):
    end = time.time() + limit
    while time.time() < end:
        v = canvas.evaluate(tid, expr, timeout=60)
        if v is not None:
            return v
        time.sleep(every)
    return None


def crawl(tid, ids, wait=300, attempts=3):
    """Modules, files, folders and pages of the given courses, merged into courses/manifest.json.

    A browser can navigate the Canvas tab away mid-crawl (a new Edge profile shows its welcome page, an SSO
    refresh): that ends the page's script, so start over in a Canvas tab, up to `attempts` times."""
    only = json.dumps(sorted(ids)) if ids else "null"
    body = "\n".join(line for line in CRAWL_JS.splitlines() if not line.startswith("//")).strip().rstrip(";")
    for attempt in range(1, attempts + 1):
        try:
            canvas.evaluate(tid, "window.__catchup = null; " + body.replace("__ONLY__", only)
                            + ".then(r => { window.__catchup = r; }, e => { window.__catchup = JSON.stringify({error: String(e)}); }); 0")
            raw = _poll(tid, "window.__catchup === undefined ? '{\"error\": \"page left\"}' : window.__catchup", 900, every=2)
        except canvas.CanvasError as e:
            raw = json.dumps({"error": str(e)})
        data = json.loads(raw) if raw else {"error": "timed out after 15 minutes"}
        if "error" not in data:
            break
        if attempt == attempts or "timed out" in str(data["error"]):
            raise canvas.CanvasError(f"listing courses failed: {data['error']}")
        time.sleep(3)
        tid = signed_in_tab(wait)[0]["id"]
    out = sync.COURSES / "manifest.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    listed = list(data["courses"])
    if out.exists():  # keep courses that weren't part of this crawl
        new = {c["id"]: c for c in data["courses"]}
        try:
            before = json.loads(out.read_text()).get("courses", [])
        except (OSError, ValueError, AttributeError):  # ok: a damaged manifest is rebuilt from this crawl
            before = []
        data["courses"] = [new.pop(c["id"], c) for c in before] + list(new.values())
    sync.write_json(out, data)
    return data, listed


def download(tid, items, say=print, wait=300):
    ok, bad = 0, []
    for n, item in enumerate(items, 1):
        name = Path(item["path"]).name.split("_", 1)[-1]
        say(f"  [{n}/{len(items)}] {name}")
        try:
            got = download_one(tid, item)
        except canvas.CanvasError as e:  # the tab went away mid-download: carry on in a fresh Canvas tab
            got = {"error": str(e)}
            tid = signed_in_tab(wait)[0]["id"]
        if "error" in got:
            bad.append((name, got["error"]))
        else:
            ok += 1
    try:
        canvas.evaluate(tid, "window.__dl = null; 0")
    except canvas.CanvasError:  # ok: freeing the page's download buffer is cleanup only
        pass
    return ok, bad


def download_one(tid, item):
    """Fetch one file in the signed-in tab and save it; {"ok": True} or {"error": why}."""
    canvas.evaluate(tid, """window.__dl = null; (async () => {
        const r = await fetch(%s, {credentials: 'include'});
        const ct = r.headers.get('content-type') || '';
        if (!r.ok || ct.includes('text/html')) { window.__dl = {error: r.status + ' ' + ct}; return; }
        const buf = new Uint8Array(await r.arrayBuffer());
        let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        window.__dl = {b64: btoa(s)};
      })().catch(e => { window.__dl = {error: String(e)}; }); 0""" % json.dumps(item["url"]))
    st = _poll(tid, "window.__dl === undefined ? {error: 'page left'} : window.__dl === null ? null : "
                    "(window.__dl.error ? {error: window.__dl.error} : {n: window.__dl.b64.length})", 180, every=0.5)
    if not st or "error" in st:
        return {"error": (st or {}).get("error", "timed out")}
    b64 = "".join(canvas.evaluate(tid, f"window.__dl.b64.slice({i}, {i + CHUNK})", timeout=120)
                  for i in range(0, st["n"], CHUNK))
    p = Path(item["path"])
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(base64.b64decode(b64))
    dl_path = Path(item["dl_state"])
    dl = json.loads(dl_path.read_text()) if dl_path.exists() else {}
    dl[str(item["id"])] = item["updated_at"]
    sync.write_json(dl_path, dl)
    return {"ok": True}


def run(ids, wait=300, say=print):
    """List, download and extract the given course ids. Returns the course folders it wrote."""
    tab, user = signed_in_tab(wait)
    say(f"Signed in to Canvas as {user['name']}. Reading your courses (this can take a minute or two)…")
    manifest, listed = crawl(tab["id"], ids, wait)
    todo = sync.pending(manifest, ids)
    say(f"{len(todo)} new or changed lecture file(s) to download.")
    ok, bad = download(signed_in_tab(wait)[0]["id"], todo, say, wait)
    if bad:
        say(f"  {len(bad)} file(s) could not be downloaded:")
        for name, why in bad:
            say(f"    ! {name}: {why}")
    slugs = []
    for c in listed:
        slug, new, skipped, failed = sync.sync_course(c)
        slugs.append(slug)
        say(f"  courses/{slug}: {len(new)} new/updated, {skipped} unchanged"
            + (f", {len(failed)} skipped (not lecture documents or locked)" if failed else ""))
    return slugs


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--list", action="store_true", help="list your active Canvas courses and exit")
    ap.add_argument("--course", type=int, action="append", help="Canvas course id (repeatable)")
    ap.add_argument("--json", action="store_true", help="with --list: print JSON")
    ap.add_argument("--wait", type=int, default=300, help="seconds to wait for sign-in (default 300)")
    a = ap.parse_args(argv)
    try:
        if a.list and a.json:
            print(json.dumps(list_courses(a.wait)))
            return 0
        if a.list:
            for c in list_courses(a.wait):
                print(f"{c['id']:>9}  {c['course_code']:<24} {c['term'] or '-':<20} {'' if c['current'] else '(ended)'}")
            return 0
        ids = a.course or canvas.profile().get("courses")
        if not ids:
            print("No courses chosen yet. Run ./catchup setup, or pass --course <id> (see --list).", file=sys.stderr)
            return 1
        run(ids, a.wait)
        return 0
    except (canvas.CanvasError, OSError) as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
