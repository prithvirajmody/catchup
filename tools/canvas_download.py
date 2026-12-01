# Run inside the browser-use harness (browser_exec) after canvas_list.py:
#   exec(open(os.path.expanduser('~/catchup/tools/canvas_download.py')).read())
# Downloads every pending lecture document through the logged-in Canvas tab (file links behind
# university SSO need the browser's session), then writes them under courses/<course>/files/.
import base64, importlib.util, json, os, time
from pathlib import Path

_ROOT = os.environ.get("CATCHUP_ROOT") or os.path.expanduser("~/catchup")
_spec = importlib.util.spec_from_file_location("catchup_sync", os.path.join(_ROOT, "tools", "sync.py"))
_sync = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_sync)

CANVAS = (os.environ.get("CATCHUP_CANVAS_URL")
          or json.load(open(os.path.join(_ROOT, "profile.json"))).get("canvas_url", "")).rstrip("/")
_tab = next((t for t in list_tabs() if t["url"].startswith(CANVAS)), None)
switch_tab(_tab["targetId"]) if _tab else (new_tab(CANVAS + "/"), wait_for_load())

_manifest = json.loads((_sync.COURSES / "manifest.json").read_text())
_todo = _sync.pending(_manifest, globals().get("ONLY_COURSE_IDS"))
print(f"{len(_todo)} files to download")

_CHUNK = 1_500_000  # base64 chars pulled per CDP call
_ok, _bad = 0, []
for item in _todo:
    js("""window.__dl = null; (async () => {
        const r = await fetch(%s, {credentials: 'include'});
        const ct = r.headers.get('content-type') || '';
        if (!r.ok || ct.includes('text/html')) { window.__dl = {error: r.status + ' ' + ct}; return; }
        const buf = new Uint8Array(await r.arrayBuffer());
        let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        window.__dl = {b64: btoa(s)};
      })().catch(e => { window.__dl = {error: String(e)}; }); 0""" % json.dumps(item["url"]))
    t0 = time.time()
    while time.time() - t0 < 180:
        time.sleep(0.5)
        st = js("window.__dl === null ? null : (window.__dl.error ? {error: window.__dl.error} : {n: window.__dl.b64.length})")
        if st is not None:
            break
    if not st or "error" in st:
        _bad.append((item["path"], (st or {}).get("error", "timeout")))
        continue
    b64 = "".join(js(f"window.__dl.b64.slice({i}, {i + _CHUNK})") for i in range(0, st["n"], _CHUNK))
    p = Path(item["path"])
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(base64.b64decode(b64))
    dl_path = Path(item["dl_state"])
    dl = json.loads(dl_path.read_text()) if dl_path.exists() else {}
    dl[str(item["id"])] = item["updated_at"]
    dl_path.write_text(json.dumps(dl, indent=1))
    _ok += 1
js("window.__dl = null; 0")
print(f"downloaded {_ok}, failed {len(_bad)}")
for path, why in _bad:
    print("  !", Path(path).name, why)
