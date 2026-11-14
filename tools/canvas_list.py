# Run inside the browser-use harness (browser_exec), with a tab logged into your Canvas:
#   exec(open(os.path.expanduser('~/catchup/tools/canvas_list.py')).read())
# Set CATCHUP_CANVAS_URL (your Canvas origin) and CATCHUP_ROOT (if not ~/catchup) in the harness's environment.
# Lists active courses with their modules, files, folders and pages through the Canvas
# REST API, using the browser's own session (read-only GETs). Writes courses/manifest.json.
import json, os, datetime

CANVAS = os.environ.get("CATCHUP_CANVAS_URL", "https://canvas.example.edu").rstrip("/")
OUT = os.path.join(os.environ.get("CATCHUP_ROOT") or os.path.expanduser("~/catchup"), "courses", "manifest.json")
ONLY = globals().get("ONLY_COURSE_IDS")  # optional list of course ids to limit the crawl

_tab = next((t for t in list_tabs() if t["url"].startswith(CANVAS)), None)
if _tab is None:
    new_tab(CANVAS + "/")
    wait_for_load()
else:
    switch_tab(_tab["targetId"])

_JS = r"""
(async () => {
  const base = location.origin;
  async function getAll(path) {
    let url = base + path; const out = [];
    while (url) {
      const r = await fetch(url, {headers: {Accept: 'application/json'}, credentials: 'same-origin'});
      if (!r.ok) return {error: r.status, partial: out};
      const j = JSON.parse((await r.text()).replace(/^while\(1\);/, ''));
      if (!Array.isArray(j)) return j;
      out.push(...j);
      const next = (r.headers.get('Link') || '').split(',').find(s => s.includes('rel="next"'));
      url = next ? next.match(/<([^>]+)>/)[1] : null;
    }
    return out;
  }
  const only = __ONLY__;
  const courses = await getAll('/api/v1/courses?enrollment_state=active&include[]=term&per_page=100');
  if (courses.error) return JSON.stringify({error: 'courses ' + courses.error});
  const out = [];
  for (const c of courses) {
    if (!c.id || c.access_restricted_by_date) continue;
    if (only && !only.includes(c.id)) continue;
    const p = `/api/v1/courses/${c.id}`;
    const [modules, files, folders, pages] = await Promise.all([
      getAll(`${p}/modules?include[]=items&per_page=100`),
      getAll(`${p}/files?per_page=100`),
      getAll(`${p}/folders?per_page=100`),
      getAll(`${p}/pages?per_page=100&sort=created_at`),
    ]);
    // Files linked from modules: fetch details individually when the Files tab is hidden.
    const fileIds = new Set(Array.isArray(files) ? files.map(f => f.id) : []);
    const extraFiles = [];
    for (const m of (Array.isArray(modules) ? modules : [])) {
      for (const it of (m.items || [])) {
        if (it.type === 'File' && !fileIds.has(it.content_id)) {
          const f = await getAll(`${p}/files/${it.content_id}`);
          if (f && !f.error) { extraFiles.push(f); fileIds.add(f.id); }
        }
      }
    }
    // Bodies of all wiki pages, listed or linked from modules (schedules and notes live here).
    const pageBodies = {};
    const pageUrls = new Set(Array.isArray(pages) ? pages.map(pg => pg.url) : []);
    for (const m of (Array.isArray(modules) ? modules : []))
      for (const it of (m.items || [])) if (it.type === 'Page' && it.page_url) pageUrls.add(it.page_url);
    for (const u of pageUrls) {
      const pg = await getAll(`${p}/pages/${u}`);
      if (pg && !pg.error) pageBodies[u] = {title: pg.title, updated_at: pg.updated_at, body: pg.body};
    }
    const syl = await getAll(`${p}?include[]=syllabus_body`);
    if (syl && syl.syllabus_body) pageBodies['__syllabus__'] = {title: 'Syllabus', updated_at: syl.updated_at, body: syl.syllabus_body};
    // Files linked from page bodies but hidden from the Files list (e.g. a schedule table on a course page).
    const linkRe = new RegExp(`/courses/${c.id}/files/(\\d+)`, 'g');
    for (const [u, pg] of Object.entries(pageBodies)) {
      for (const m of (pg.body || '').matchAll(linkRe)) {
        const fid = Number(m[1]);
        if (fileIds.has(fid)) continue;
        const f = await getAll(`${p}/files/${fid}`);
        if (f && !f.error) { f.linked_from_page = u; extraFiles.push(f); fileIds.add(fid); }
      }
    }
    out.push({
      id: c.id, name: c.name, course_code: c.course_code,
      term: c.term ? {name: c.term.name, start_at: c.term.start_at, end_at: c.term.end_at} : null,
      modules, files: Array.isArray(files) ? files.concat(extraFiles) : {error: files.error, module_files: extraFiles},
      folders, pages, page_bodies: pageBodies,
    });
  }
  return JSON.stringify({fetched_at: new Date().toISOString(), courses: out});
})()
"""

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
    print("ERROR", _data["error"], "- is the tab logged in?", page_info())
else:
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w") as fh:
        json.dump(_data, fh, indent=1)
    for c in _data["courses"]:
        fl = c["files"] if isinstance(c["files"], list) else c["files"].get("module_files", [])
        nmod = len(c["modules"]) if isinstance(c["modules"], list) else c["modules"]
        print(f'{c["id"]:>8}  {c["course_code"]:<28} term={c["term"]["name"] if c["term"] else "-":<18} '
              f'modules={nmod} files={len(fl)} pages={len(c["page_bodies"])}')
    print("wrote", OUT)
