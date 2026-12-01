# Run inside the browser-use harness (browser_exec), with a tab logged into your Canvas:
#   exec(open(os.path.expanduser('~/catchup/tools/canvas_list.py')).read())
# Set CATCHUP_ROOT (if not ~/catchup) in the harness's environment; the Canvas origin comes from CATCHUP_CANVAS_URL
# or profile.json. Outside the harness, use tools/canvas_sync.py instead (it needs no browser-use).
# Lists active courses with their modules, files, folders and pages through the Canvas
# REST API, using the browser's own session (read-only GETs). Writes courses/manifest.json.
import json, os, datetime

_ROOT = os.environ.get("CATCHUP_ROOT") or os.path.expanduser("~/catchup")
CANVAS = (os.environ.get("CATCHUP_CANVAS_URL")
          or json.load(open(os.path.join(_ROOT, "profile.json"))).get("canvas_url", "")).rstrip("/")
OUT = os.path.join(_ROOT, "courses", "manifest.json")
ONLY = globals().get("ONLY_COURSE_IDS")  # optional list of course ids to limit the crawl

_tab = next((t for t in list_tabs() if t["url"].startswith(CANVAS)), None)
if _tab is None:
    new_tab(CANVAS + "/")
    wait_for_load()
else:
    switch_tab(_tab["targetId"])

_JS = "\n".join(l for l in open(os.path.join(_ROOT, "tools", "canvas_crawl.js")).read().splitlines() if not l.startswith("//"))

# Runtime.evaluate times out after ~5 s, so start the crawl in the page and poll for it.
import time as _time
js("window.__catchup = null; " + _JS.strip().rstrip(";").replace("__ONLY__", json.dumps(ONLY) if ONLY else "null")
   + ".then(r => { window.__catchup = r; }, e => { window.__catchup = JSON.stringify({error: String(e)}); }); 0")
_raw, _t0 = None, _time.time()
while _raw is None and _time.time() - _t0 < 600:
    _time.sleep(2)
    _raw = js("window.__catchup")
_data = json.loads(_raw) if _raw else {"error": "timed out after 600 s"}
if "error" in _data:
    print("ERROR", _data["error"], "- signed out? run: .venv/bin/python tools/canvas.py login", page_info())
else:
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    _listed = list(_data["courses"])
    if ONLY and os.path.exists(OUT):  # a partial crawl updates its courses and keeps the others in the manifest
        _new = {c["id"]: c for c in _data["courses"]}
        _old = json.load(open(OUT)).get("courses", [])
        _data["courses"] = [_new.pop(c["id"], c) for c in _old] + list(_new.values())
    with open(OUT, "w") as fh:
        json.dump(_data, fh, indent=1)
    for c in _listed:
        fl = c["files"] if isinstance(c["files"], list) else c["files"].get("module_files", [])
        nmod = len(c["modules"]) if isinstance(c["modules"], list) else c["modules"]
        print(f'{c["id"]:>8}  {c["course_code"]:<28} term={c["term"]["name"] if c["term"] else "-":<18} '
              f'modules={nmod} files={len(fl)} pages={len(c["page_bodies"])}')
    print("wrote", OUT)
