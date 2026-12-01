// Crawl of the signed-in user's active Canvas courses: modules, files, folders, wiki pages and syllabus.
// Read-only GETs with the page's own session. Evaluated in a Canvas tab by tools/canvas_sync.py (standalone)
// and tools/canvas_list.py (browser-use harness); __ONLY__ is replaced with a list of course ids or null.
(async () => {
  const base = location.origin;
  async function get(url) {  // a dropped connection gets two more tries
    for (let n = 0; ; n++) {
      try { return await fetch(url, {headers: {Accept: 'application/json'}, credentials: 'same-origin'}); }
      catch (e) { if (n >= 2) throw e; await new Promise(ok => setTimeout(ok, 1000 * (n + 1))); }
    }
  }
  async function getAll(path) {
    let url = base + path; const out = [];
    while (url) {
      const r = await get(url);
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
